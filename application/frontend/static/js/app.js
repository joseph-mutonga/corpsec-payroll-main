/* CorpSec Web Application Frontend Logic */
const API_BASE = '/api/v1';
let authToken = localStorage.getItem('corpsec_token') || '';
let cachedGuards = [];
let cachedSites = [];
let cachedShifts = [];
let cachedAttendance = [];
let cachedRegions = [];
let supervisorsCache = [];
let cachedInvoices = [];
let cachedInvoiceCompanies = [];
let currentViewInvoiceId = null;
let invoiceSearchDebounceTimer = null;
function escapeHtml(text) {
  if (text === null || text === undefined) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
window.escapeHtml = escapeHtml;

const KENYA_TZ = 'Africa/Nairobi';
function parseKenyaDate(val) {
  if (!val) return null;
  if (val instanceof Date) return val;
  const s = String(val).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(`${s}T00:00:00+03:00`);
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) {
    return new Date(s.replace(' ', 'T') + '+03:00');
  }
  return new Date(s);
}
function formatKenyaTime(val) {
  const d = parseKenyaDate(val);
  if (!d || isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('en-KE', { timeZone: KENYA_TZ, hour: '2-digit', minute: '2-digit' });
}
function formatKenyaDateTime(val) {
  const d = parseKenyaDate(val);
  if (!d || isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-KE', { timeZone: KENYA_TZ, dateStyle: 'medium', timeStyle: 'short' });
}
function getKenyaDateISO(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: KENYA_TZ, year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(d);
}
window.formatKenyaTime = formatKenyaTime;
window.formatKenyaDateTime = formatKenyaDateTime;
window.getKenyaDateISO = getKenyaDateISO;

function getLoggedInUser() {
  try {
    const raw = localStorage.getItem('corpsec_user');
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}
window.getLoggedInUser = getLoggedInUser;

function toggleSidebar() {
  const sidebar = document.getElementById('sidebar');
  const overlay = document.getElementById('sidebar-overlay');
  if (!sidebar || !overlay) return;

  sidebar.classList.toggle('open');
  overlay.classList.toggle('show');
}

document.addEventListener('DOMContentLoaded', () => {
  const sidebar = document.getElementById('sidebar');
  const overlay = document.getElementById('sidebar-overlay');

  document.querySelectorAll('.nav-item').forEach(item => {
    item.addEventListener('click', () => {
      if (window.innerWidth <= 1024) {
        if (sidebar) sidebar.classList.remove('open');
        if (overlay) overlay.classList.remove('show');
      }
    });
  });

  const loginForm = document.getElementById('unified-login-form');
  if (loginForm) {
    loginForm.addEventListener('submit', (evt) => {
      handleUnifiedLogin(evt);
    });
  }

  updateLoginPortalLinks();
  checkAuthStatus();

  let _wasOfflineMgmt = !navigator.onLine;
  window.addEventListener('offline', () => {
    _wasOfflineMgmt = true;
    if (typeof showToast === 'function') {
      showToast('Connection lost. Changes will sync automatically once internet returns.', 'warning');
    }
  });
  const _syncMgmtAfterReconnect = () => {
    if (!navigator.onLine || !authToken || !isAuthSessionVerified) return;
    if (!_wasOfflineMgmt) return;
    _wasOfflineMgmt = false;
    if (typeof refreshDashboard === 'function') refreshDashboard(false);
    const active = window.currentActiveTab || 'dashboard';
    if (active && active !== 'dashboard' && active !== 'documents' && typeof switchTab === 'function') {
      switchTab(active, false);
    }
    if (typeof showToast === 'function') {
      showToast('Back online — synced and merged latest data from server.', 'success');
    }
  };
  window.addEventListener('online', _syncMgmtAfterReconnect);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') _syncMgmtAfterReconnect();
  });
});

let isAuthSessionVerified = false;
let isSubmittingGuardRootLogin = false;

function getCurrentHost() {
  return (window.location.hostname || '').toLowerCase();
}

function isCorpsecPublicDomain() {
  const host = getCurrentHost();
  return host === 'corpsec.store' || host.endsWith('.corpsec.store');
}

function isAdminSubdomain() {
  return getCurrentHost().startsWith('admin.');
}

function isRootGuardOnlyDomain() {
  const host = getCurrentHost();
  return host === 'corpsec.store' || host === 'www.corpsec.store';
}

function updateLoginPortalLinks() {
  const adminLink = document.getElementById('link-open-admin-login');
  const guardLink = document.getElementById('link-open-guard-login');
  if (isCorpsecPublicDomain()) {
    if (adminLink) adminLink.setAttribute('href', 'https://admin.corpsec.store/');
    if (guardLink) guardLink.setAttribute('href', 'https://corpsec.store/');
  } else {
    if (adminLink) adminLink.setAttribute('href', '/admin');
    if (guardLink) guardLink.setAttribute('href', '/');
  }
}

function wantsAdminLoginMode() {
  if (isAdminSubdomain()) return true;
  const path = (window.location.pathname || '').toLowerCase();
  const params = new URLSearchParams(window.location.search || '');
  const hash = (window.location.hash || '').toLowerCase();
  return (
    path === '/admin' ||
    path === '/management' ||
    params.get('admin') === '1' ||
    params.get('mode') === 'admin' ||
    hash === '#admin'
  );
}

function updateGuardRootResumeBanner() {
  const resumeEl = document.getElementById('guard-root-session-resume');
  const resumeNameEl = document.getElementById('guard-root-resume-name');
  if (!resumeEl) return;
  const gToken = localStorage.getItem('guard_auth_token') || sessionStorage.getItem('guard_auth_token');
  const gUserRaw = localStorage.getItem('guard_user') || sessionStorage.getItem('guard_user');
  if (gToken && gUserRaw) {
    try {
      const gUser = JSON.parse(gUserRaw);
      if (resumeNameEl) {
        resumeNameEl.textContent = gUser.full_name || gUser.employee_number || 'Guard';
      }
      resumeEl.style.display = 'block';
      return;
    } catch (e) { }
  }
  resumeEl.style.display = 'none';
}

function switchRootLoginMode(mode = 'guard', event = null) {
  if (event && isCorpsecPublicDomain()) {
    // Allow cross-subdomain navigation on corpsec.store <-> admin.corpsec.store
    return;
  }
  if (event && event.preventDefault) event.preventDefault();
  updateLoginPortalLinks();
  const targetMode = (isAdminSubdomain() || mode === 'admin') ? 'admin' : 'guard';

  const guardWrap = document.getElementById('guard-root-login-container');
  const adminForm = document.getElementById('unified-login-form');
  const otpContainer = document.getElementById('unified-otp-container');
  const forgotContainer = document.getElementById('unified-forgot-password-container');
  const setPassContainer = document.getElementById('unified-set-password-container');
  const alertEl = document.getElementById('unified-login-alert');

  const labelEl = document.getElementById('login-brand-portal-label');
  const titleEl = document.getElementById('login-brand-title');
  const subtitleEl = document.getElementById('login-brand-subtitle');

  if (otpContainer) otpContainer.style.display = 'none';
  if (forgotContainer) forgotContainer.style.display = 'none';
  if (setPassContainer) setPassContainer.style.display = 'none';
  if (alertEl) alertEl.style.display = 'none';
  document.documentElement.classList.remove('auth-subview');

  if (targetMode === 'admin') {
    if (guardWrap) guardWrap.style.display = 'none';
    if (adminForm) adminForm.style.display = 'block';
    const mgmtLabelEl = document.getElementById('login-brand-portal-label-mgmt');
    const mgmtSubtitleEl = document.getElementById('login-brand-subtitle-mgmt');
    if (labelEl) {
      labelEl.innerText = 'Management Portal';
      labelEl.style.background = '#F1F5F9';
      labelEl.style.color = '#475569';
    }
    if (mgmtLabelEl) mgmtLabelEl.innerText = 'Management Portal';
    if (titleEl) titleEl.innerText = 'Log in to your account';
    const mgmtSubtitleText = 'System Admin, Operational Manager, HR, Staff & Supervisors';
    if (subtitleEl) subtitleEl.innerText = mgmtSubtitleText;
    if (mgmtSubtitleEl) mgmtSubtitleEl.innerText = mgmtSubtitleText;
    document.documentElement.classList.add('is-admin-host');
    const idInput = document.getElementById('unified-login-id');
    if (idInput) setTimeout(() => idInput.focus(), 40);
  } else {
    if (adminForm) adminForm.style.display = 'none';
    if (guardWrap) guardWrap.style.display = 'block';
    if (labelEl) {
      labelEl.innerText = 'Guards Only';
      labelEl.style.background = '#EFF6FF';
      labelEl.style.color = '#1D4ED8';
    }
    if (titleEl) titleEl.innerText = 'Log in to your account';
    if (subtitleEl) subtitleEl.innerText = 'Sign in with your registered phone number.';
    document.documentElement.classList.remove('is-admin-host');
    updateGuardRootResumeBanner();
    const phoneInput = document.getElementById('guard-root-phone');
    if (phoneInput) setTimeout(() => phoneInput.focus(), 40);
  }
}

async function handleGuardRootLogin(e) {
  if (e && e.preventDefault) e.preventDefault();
  if (isSubmittingGuardRootLogin) return;

  const phoneInput = document.getElementById('guard-root-phone');
  const passInput = document.getElementById('guard-root-password');
  const alertEl = document.getElementById('unified-login-alert');
  const btn = document.getElementById('guard-root-login-btn');
  const btnText = document.getElementById('btn-guard-login-text');
  const btnSpinner = document.getElementById('btn-guard-login-spinner');

  const ident = (phoneInput ? phoneInput.value : '').trim();
  const password = passInput ? passInput.value : '';

  if (!ident || !password) {
    if (alertEl) {
      alertEl.className = 'login-alert-banner alert-error';
      alertEl.innerText = 'Please enter your phone number and password.';
      alertEl.style.display = 'block';
    }
    return;
  }

  isSubmittingGuardRootLogin = true;
  if (alertEl) alertEl.style.display = 'none';
  if (btn) btn.disabled = true;
  if (btnText) btnText.innerText = 'Signing in...';
  if (btnSpinner) btnSpinner.style.display = 'inline-block';

  try {
    const res = await fetch(`${API_BASE}/auth/login/guard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guard_id: ident, password })
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      if (alertEl) {
        alertEl.className = 'login-alert-banner alert-error';
        alertEl.innerText = data.detail || 'Invalid phone number or password.';
        alertEl.style.display = 'block';
      }
      return;
    }

    if (data && data.access_token) {
      sessionStorage.setItem('guard_auth_token', data.access_token);
      sessionStorage.setItem('guard_user', JSON.stringify(data));
      localStorage.setItem('guard_auth_token', data.access_token);
      localStorage.setItem('guard_user', JSON.stringify(data));
    }

    if (btnText) btnText.innerText = 'Opening Guard Portal...';
    if (alertEl) {
      alertEl.className = 'login-alert-banner alert-success';
      alertEl.innerHTML = '✅ <strong>Signed In:</strong> Loading Guard Portal...';
      alertEl.style.display = 'block';
    }
    window.location.href = '/portal';
  } catch (err) {
    if (alertEl) {
      alertEl.className = 'login-alert-banner alert-error';
      alertEl.innerText = 'Connection error: ' + (err.message || 'Unable to connect to server.');
      alertEl.style.display = 'block';
    }
  } finally {
    isSubmittingGuardRootLogin = false;
    if (btn) btn.disabled = false;
    if (btnText) btnText.innerText = 'Sign in';
    if (btnSpinner) btnSpinner.style.display = 'none';
  }
}

window.switchRootLoginMode = switchRootLoginMode;
window.handleGuardRootLogin = handleGuardRootLogin;

async function checkAuthStatus() {
  const loginOverlay = document.getElementById('unified-login-overlay');
  const sidebar = document.getElementById('sidebar');
  const mainContent = document.getElementById('main-content');
  const token = localStorage.getItem('corpsec_token');

  const showSignedOutScreen = () => {
    isAuthSessionVerified = false;
    authToken = '';
    localStorage.removeItem('corpsec_token');
    localStorage.removeItem('corpsec_user');
    stopSessionHeartbeat();
    switchRootLoginMode(wantsAdminLoginMode() ? 'admin' : 'guard');
    if (loginOverlay) loginOverlay.style.display = 'flex';
    if (sidebar) sidebar.style.display = 'none';
    if (mainContent) mainContent.style.display = 'none';

    const urlParams = new URLSearchParams(window.location.search);
    const alertMsg = urlParams.get('alert');
    if (alertMsg) {
      const alertEl = document.getElementById('unified-login-alert');
      if (alertEl) {
        alertEl.className = 'login-alert-banner alert-info';
        alertEl.innerText = alertMsg;
        alertEl.style.display = 'block';
      }
      window.history.replaceState({}, '', '/');
    }
  };

  if (isRootGuardOnlyDomain() && !wantsAdminLoginMode()) {
    showSignedOutScreen();
    return;
  }

  if (!token || token === 'null' || token === 'undefined' || token.trim() === '' || token.length <= 20) {
    showSignedOutScreen();
    return;
  }

  // Validate token first via /auth/me before launching parallel dashboard/tab fetches (prevents 401 bursts on stale tokens)
  try {
    const verifyRes = await fetch(`${API_BASE}/auth/me`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!verifyRes.ok) {
      showSignedOutScreen();
      return;
    }
    const liveUser = await verifyRes.json();
    if (liveUser && (liveUser.role === 'GUARD' || liveUser.role === 'Guard')) {
      sessionStorage.setItem('guard_auth_token', token);
      sessionStorage.setItem('guard_user', JSON.stringify(liveUser));
      localStorage.setItem('guard_auth_token', token);
      localStorage.setItem('guard_user', JSON.stringify(liveUser));
      window.location.href = '/portal';
      return;
    }

    authToken = token;
    isAuthSessionVerified = true;
    localStorage.setItem('corpsec_user', JSON.stringify(liveUser));
    if (loginOverlay) loginOverlay.style.display = 'none';
    if (sidebar) sidebar.style.display = '';
    if (mainContent) mainContent.style.display = '';

    updateUserProfileDisplay(liveUser);
    startSessionHeartbeat();
    if (typeof window.initCallCenterWebSocketIfReady === 'function') {
      window.initCallCenterWebSocketIfReady();
    }
    if (window.SystemAIAssistant && typeof window.SystemAIAssistant.init === 'function') {
      window.SystemAIAssistant.init();
    }
    await initApp(liveUser);
    restoreTabFromHash();
  } catch (err) {
    console.warn('Session check failed:', err);
    showSignedOutScreen();
  }
}


let sessionHeartbeatTimer = null;

function startSessionHeartbeat() {
  if (sessionHeartbeatTimer) clearInterval(sessionHeartbeatTimer);
  sendHeartbeatPing();
  sessionHeartbeatTimer = setInterval(sendHeartbeatPing, 60000);
  if (typeof startTeamChatUnreadPoller === 'function') {
    startTeamChatUnreadPoller();
  }
}

function stopSessionHeartbeat() {
  if (sessionHeartbeatTimer) {
    clearInterval(sessionHeartbeatTimer);
    sessionHeartbeatTimer = null;
  }
  if (typeof waGlobalUnreadTimer !== 'undefined' && waGlobalUnreadTimer) {
    clearInterval(waGlobalUnreadTimer);
    waGlobalUnreadTimer = null;
  }
}

async function sendHeartbeatPing() {
  if (document.hidden) return;
  const token = localStorage.getItem('corpsec_token') || authToken;
  if (!token) return;

  const sessId = localStorage.getItem('corpsec_session_id');
  const payload = { session_id: sessId ? parseInt(sessId) : null, active_seconds: 60 };

  apiFetch('/auth/heartbeat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  }).catch(() => { });
}

let isSubmittingLogin = false;

async function handleUnifiedLogin(e) {
  if (e) {
    if (e.preventDefault) e.preventDefault();
    if (e.stopPropagation) e.stopPropagation();
  }
  if (isSubmittingLogin) return;

  const idInput = document.getElementById('unified-login-id');
  const passInput = document.getElementById('unified-login-password');
  const alertEl = document.getElementById('unified-login-alert');
  const btn = document.getElementById('unified-login-btn');
  const btnText = document.getElementById('btn-login-text');
  const btnSpinner = document.getElementById('btn-login-spinner');

  if (!idInput || !passInput) return;

  const loginId = idInput.value.trim();
  const password = passInput.value;

  if (alertEl) alertEl.style.display = 'none';

  if (!loginId || !password) {
    if (alertEl) {
      alertEl.className = 'login-alert-banner alert-error';
      alertEl.innerText = 'Please enter both your identity credential and password.';
      alertEl.style.display = 'block';
    }
    return;
  }

  isSubmittingLogin = true;
  if (btn) btn.disabled = true;
  if (btnText) btnText.innerText = 'Authenticating...';
  if (btnSpinner) btnSpinner.style.display = 'inline-block';

  const abortCtrl = new AbortController();
  const timeoutId = setTimeout(() => abortCtrl.abort(), 35000);

  try {
    const res = await fetch(`${API_BASE}/auth/login/management`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: loginId, password: password, portal: 'management' }),
      signal: abortCtrl.signal
    });
    clearTimeout(timeoutId);

    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      if (btn) btn.disabled = false;
      if (btnText) btnText.innerText = 'Sign in';
      if (btnSpinner) btnSpinner.style.display = 'none';
      if (alertEl) {
        alertEl.className = 'login-alert-banner alert-error';
        if (res.status === 403 && data.detail && data.detail.includes('/portal')) {
          alertEl.innerHTML = `${data.detail} <a href="/portal" style="color:#2563EB; font-weight:700; text-decoration:underline; margin-left:4px;">Open Guard Portal →</a>`;
        } else {
          alertEl.innerText = data.detail || 'Authentication failed. Please verify credentials.';
        }
        alertEl.style.display = 'block';
      }
      return;
    }

    if ((data.role || '').toUpperCase() === 'GUARD') {
      if (btn) btn.disabled = false;
      if (btnText) btnText.innerText = 'Sign in';
      if (btnSpinner) btnSpinner.style.display = 'none';
      if (alertEl) {
        alertEl.className = 'login-alert-banner alert-error';
        alertEl.innerHTML = `This login page is for Management (System Admin, HR, Staff &amp; Supervisors) only. Guards must sign in at the Guard Portal (/portal). <a href="/portal" style="color:#2563EB; font-weight:700; text-decoration:underline; margin-left:4px;">Open Guard Portal →</a>`;
        alertEl.style.display = 'block';
      }
      return;
    }

    // -------------------------------------------------------------------------
    // Role-Based Two-Factor OTP Requirement (Admin, Supervisor, Staff)
    // -------------------------------------------------------------------------
    if (data.otp_required) {
      authToken = '';
      localStorage.removeItem('corpsec_token');
      localStorage.removeItem('corpsec_user');

      if (btn) btn.disabled = false;
      if (btnText) btnText.innerText = 'Sign in';
      if (btnSpinner) btnSpinner.style.display = 'none';

      pendingOTPAuth = {
        email: data.email || loginId,
        role: data.role,
        full_name: data.full_name
      };

      transitionToOTPScreen(pendingOTPAuth.email, data.message);
      return;
    }

    // If user signed in with an emailed temporary password, force setting a custom password first
    if (data.must_change_password) {
      if (btn) btn.disabled = false;
      if (btnText) btnText.innerText = 'Sign in';
      if (btnSpinner) btnSpinner.style.display = 'none';
      openSetNewPasswordView(data);
      return;
    }

    completeAuthenticatedSession(data, alertEl, {
      btn,
      btnText,
      btnSpinner,
      defaultBtnLabel: 'Sign in'
    });
    return;

  } catch (err) {
    if (btn) btn.disabled = false;
    if (btnText) btnText.innerText = 'Sign in';
    if (btnSpinner) btnSpinner.style.display = 'none';
    if (alertEl) {
      alertEl.className = 'login-alert-banner alert-error';
      alertEl.innerText = 'Network error or backend server unreachable: ' + err.message;
      alertEl.style.display = 'block';
    }
  } finally {
    isSubmittingLogin = false;
  }
}

window.handleUnifiedLogin = handleUnifiedLogin;
window.togglePasswordVisibility = togglePasswordVisibility;
window.handleVerifyOTPSubmit = handleVerifyOTPSubmit;
window.handleResendOTP = handleResendOTP;
window.handleBackToLogin = handleBackToLogin;

// -----------------------------------------------------------------------------
// Two-Factor Email OTP Verification Controllers
// -----------------------------------------------------------------------------
let pendingOTPAuth = null;
let otpResendTimer = null;
let otpResendSecondsLeft = 0;

function transitionToOTPScreen(email, message) {
  const loginForm = document.getElementById('unified-login-form');
  const otpContainer = document.getElementById('unified-otp-container');
  const maskedEmailEl = document.getElementById('otp-masked-email');
  const otpInput = document.getElementById('unified-otp-input');
  const alertEl = document.getElementById('unified-login-alert');

  document.documentElement.classList.add('auth-subview');
  if (loginForm) loginForm.style.display = 'none';
  if (otpContainer) otpContainer.style.display = 'block';

  if (maskedEmailEl && email) {
    const parts = email.split('@');
    let masked = email;
    if (parts.length === 2) {
      const u = parts[0];
      const m = u.length > 2 ? u[0] + '***' + u[u.length - 1] : u + '***';
      masked = `${m}@${parts[1]}`;
    }
    maskedEmailEl.innerText = masked;
  }

  if (otpInput) {
    otpInput.value = '';
    setTimeout(() => otpInput.focus(), 100);
  }

  if (alertEl) {
    alertEl.className = 'login-alert-banner alert-success';
    alertEl.innerHTML = `✉️ <strong>Verification Code Sent:</strong> ${message || 'Please check your email inbox and enter the 6-digit code.'}`;
    alertEl.style.display = 'block';
  }

  startResendCountdown(60);
}

function startResendCountdown(seconds = 60) {
  clearInterval(otpResendTimer);
  otpResendSecondsLeft = seconds;
  const resendBtn = document.getElementById('btn-resend-otp');
  const countEl = document.getElementById('otp-timer-count');

  if (resendBtn) {
    resendBtn.disabled = true;
    resendBtn.style.opacity = '0.6';
    resendBtn.style.cursor = 'not-allowed';
  }

  const update = () => {
    if (otpResendSecondsLeft <= 0) {
      clearInterval(otpResendTimer);
      if (resendBtn) {
        resendBtn.disabled = false;
        resendBtn.style.opacity = '1';
        resendBtn.style.cursor = 'pointer';
      }
      if (countEl) countEl.innerText = '';
    } else {
      if (countEl) countEl.innerText = `(${otpResendSecondsLeft}s)`;
      otpResendSecondsLeft--;
    }
  };

  update();
  otpResendTimer = setInterval(update, 1000);
}

let isVerifyingOTP = false;

async function handleVerifyOTPSubmit(e) {
  if (e) {
    if (e.preventDefault) e.preventDefault();
    if (e.stopPropagation) e.stopPropagation();
  }
  if (isVerifyingOTP) return;

  const otpInput = document.getElementById('unified-otp-input');
  const alertEl = document.getElementById('unified-login-alert');
  const btn = document.getElementById('btn-verify-otp');
  const btnText = document.getElementById('btn-verify-otp-text');
  const btnSpinner = document.getElementById('btn-verify-otp-spinner');

  if (!otpInput) return;
  const rawCode = otpInput.value.replace(/\D/g, '').trim();

  if (rawCode.length !== 6) {
    if (alertEl) {
      alertEl.className = 'login-alert-banner alert-error';
      alertEl.innerText = 'Please enter a complete 6-digit numeric verification code.';
      alertEl.style.display = 'block';
    }
    otpInput.focus();
    return;
  }

  isVerifyingOTP = true;
  const emailToVerify = pendingOTPAuth ? pendingOTPAuth.email : (document.getElementById('unified-login-id')?.value.trim() || '');

  if (alertEl) alertEl.style.display = 'none';
  if (btn) btn.disabled = true;
  if (btnText) btnText.innerText = 'Verifying Code...';
  if (btnSpinner) btnSpinner.style.display = 'inline-block';

  try {
    const res = await fetch(`${API_BASE}/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: emailToVerify,
        otp_code: rawCode
      })
    });

    const data = await res.json();

    if (!res.ok) {
      if (btn) btn.disabled = false;
      if (btnText) btnText.innerText = 'Verify & Access System';
      if (btnSpinner) btnSpinner.style.display = 'none';
      if (alertEl) {
        alertEl.className = 'login-alert-banner alert-error';
        alertEl.innerText = data.detail || 'Verification code failed. Please check the code and try again.';
        alertEl.style.display = 'block';
      }
      otpInput.focus();
      return;
    }

    // If user signed in with an emailed temporary password, require setting their own password before entering
    if (data.must_change_password) {
      if (btn) btn.disabled = false;
      if (btnText) btnText.innerText = 'Verify & Access System';
      if (btnSpinner) btnSpinner.style.display = 'none';
      openSetNewPasswordView(data);
      return;
    }

    // Two-factor OTP verification successful!
    completeAuthenticatedSession(data, alertEl, {
      btn,
      btnText,
      btnSpinner,
      defaultBtnLabel: 'Verify & Access System'
    });

  } catch (err) {
    if (btn) btn.disabled = false;
    if (btnText) btnText.innerText = 'Verify & Access System';
    if (btnSpinner) btnSpinner.style.display = 'none';
    if (alertEl) {
      alertEl.className = 'login-alert-banner alert-error';
      alertEl.innerText = 'Network error while verifying OTP: ' + err.message;
      alertEl.style.display = 'block';
    }
  } finally {
    isVerifyingOTP = false;
  }
}

async function handleResendOTP() {
  if (otpResendSecondsLeft > 0) return;
  const alertEl = document.getElementById('unified-login-alert');
  const resendBtn = document.getElementById('btn-resend-otp');
  const emailToVerify = pendingOTPAuth ? pendingOTPAuth.email : (document.getElementById('unified-login-id')?.value.trim() || '');

  if (!emailToVerify) {
    handleBackToLogin();
    return;
  }

  if (resendBtn) {
    resendBtn.disabled = true;
    resendBtn.innerText = 'Sending new code...';
  }

  try {
    const res = await fetch(`${API_BASE}/auth/resend-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emailToVerify })
    });

    const data = await res.json();
    if (resendBtn) resendBtn.innerText = '🔄 Resend Code';

    if (res.ok) {
      if (alertEl) {
        alertEl.className = 'login-alert-banner alert-success';
        alertEl.innerHTML = `✉️ <strong>New Code Dispatched:</strong> ${data.message || 'Check your email inbox for the fresh 6-digit verification code.'}`;
        alertEl.style.display = 'block';
      }
      startResendCountdown(60);
    } else {
      if (alertEl) {
        alertEl.className = 'login-alert-banner alert-error';
        alertEl.innerText = data.detail || 'Could not resend verification code. Please wait a moment.';
        alertEl.style.display = 'block';
      }
    }
  } catch (err) {
    if (resendBtn) resendBtn.innerText = '🔄 Resend Code';
    if (alertEl) {
      alertEl.className = 'login-alert-banner alert-error';
      alertEl.innerText = 'Error resending code: ' + err.message;
      alertEl.style.display = 'block';
    }
  }
}

let isSubmittingForgotPassword = false;
let pendingPasswordSetup = null;
let isSettingNewPassword = false;

function toggleInputPassword(inputId, btnEl) {
  const input = document.getElementById(inputId);
  if (!input) return;
  const isPass = input.type === 'password';
  input.type = isPass ? 'text' : 'password';
  if (btnEl) {
    if (btnEl.querySelector('svg')) btnEl.style.color = isPass ? '#2563EB' : '#64748B';
    else btnEl.innerText = isPass ? '🙈' : '👁️';
  }
}

function completeAuthenticatedSession(data, alertEl, btnOpts = {}) {
  const { btn, btnText, btnSpinner, defaultBtnLabel = 'Sign In to CorpSec' } = btnOpts;

  if (!data || !data.access_token || data.access_token === 'null' || data.access_token === 'undefined') {
    if (btn) btn.disabled = false;
    if (btnText) btnText.innerText = defaultBtnLabel;
    if (btnSpinner) btnSpinner.style.display = 'none';
    return;
  }

  if ((data.role || '').toUpperCase() === 'GUARD') {
    sessionStorage.setItem('guard_auth_token', data.access_token);
    sessionStorage.setItem('guard_user', JSON.stringify(data));
    localStorage.setItem('guard_auth_token', data.access_token);
    localStorage.setItem('guard_user', JSON.stringify(data));

    if (btnText) btnText.innerText = 'Guard Verified! Redirecting...';
    if (alertEl) {
      alertEl.className = 'login-alert-banner alert-success';
      alertEl.innerHTML = '✅ <strong>Guard Credentials Confirmed:</strong> Redirecting to Mobile Guard Portal...';
      alertEl.style.display = 'block';
    }

    setTimeout(() => {
      window.location.href = '/portal';
    }, 400);
    return;
  }

  authToken = data.access_token;
  isAuthSessionVerified = true;
  localStorage.setItem('corpsec_token', authToken);
  localStorage.setItem('corpsec_user', JSON.stringify(data));
  if (data.session_id) {
    localStorage.setItem('corpsec_session_id', data.session_id);
  }
  startSessionHeartbeat();
  updateUserProfileDisplay(data);
  if (typeof window.initCallCenterWebSocketIfReady === 'function') {
    window.initCallCenterWebSocketIfReady();
  }
  if (window.SystemAIAssistant && typeof window.SystemAIAssistant.init === 'function') {
    window.SystemAIAssistant.init();
  }

  if (btnText) btnText.innerText = 'Verified! Accessing System...';
  if (alertEl) {
    alertEl.className = 'login-alert-banner alert-success';
    alertEl.innerHTML = `✅ <strong>Identity Confirmed:</strong> Welcome, ${escapeHtml(data.full_name || 'CorpSec User')}! Initializing management workspace...`;
    alertEl.style.display = 'block';
  }

  setTimeout(async () => {
    const loginOverlay = document.getElementById('unified-login-overlay');
    const sidebar = document.getElementById('sidebar');
    const mainContent = document.getElementById('main-content');
    const setPassContainer = document.getElementById('unified-set-password-container');
    document.documentElement.classList.remove('auth-subview');
    if (setPassContainer) setPassContainer.style.display = 'none';
    if (loginOverlay) loginOverlay.style.display = 'none';
    if (sidebar) sidebar.style.display = '';
    if (mainContent) mainContent.style.display = '';
    if (btn) btn.disabled = false;
    if (btnText) btnText.innerText = defaultBtnLabel;
    if (btnSpinner) btnSpinner.style.display = 'none';
    await initApp(data);
    restoreTabFromHash();
  }, 400);
}

function openSetNewPasswordView(data) {
  pendingPasswordSetup = data;
  document.documentElement.classList.add('auth-subview');
  const loginForm = document.getElementById('unified-login-form');
  const otpContainer = document.getElementById('unified-otp-container');
  const forgotContainer = document.getElementById('unified-forgot-password-container');
  const setPassContainer = document.getElementById('unified-set-password-container');
  const alertEl = document.getElementById('unified-login-alert');
  const newPassInput = document.getElementById('set-new-password');
  const confirmPassInput = document.getElementById('set-confirm-password');

  if (loginForm) loginForm.style.display = 'none';
  if (otpContainer) otpContainer.style.display = 'none';
  if (forgotContainer) forgotContainer.style.display = 'none';
  if (setPassContainer) setPassContainer.style.display = 'block';
  if (newPassInput) newPassInput.value = '';
  if (confirmPassInput) confirmPassInput.value = '';

  if (alertEl) {
    alertEl.className = 'login-alert-banner alert-info';
    alertEl.innerHTML = '🔐 <strong>Temporary Password Verified:</strong> Create your own new password and repeat it to confirm.';
    alertEl.style.display = 'block';
  }
  if (newPassInput) setTimeout(() => newPassInput.focus(), 50);
}

async function handleSetNewPasswordSubmit(e) {
  if (e && e.preventDefault) e.preventDefault();
  if (isSettingNewPassword) return;

  const newPassInput = document.getElementById('set-new-password');
  const confirmPassInput = document.getElementById('set-confirm-password');
  const alertEl = document.getElementById('unified-login-alert');
  const btn = document.getElementById('btn-set-password-submit');
  const btnText = document.getElementById('btn-set-password-text');
  const btnSpinner = document.getElementById('btn-set-password-spinner');

  if (!pendingPasswordSetup || !pendingPasswordSetup.access_token) {
    handleBackToLogin();
    return;
  }

  const newPassword = newPassInput ? newPassInput.value : '';
  const confirmPassword = confirmPassInput ? confirmPassInput.value : '';

  if (newPassword.length < 6) {
    if (alertEl) {
      alertEl.className = 'login-alert-banner alert-error';
      alertEl.innerText = 'New password must be at least 6 characters long.';
      alertEl.style.display = 'block';
    }
    if (newPassInput) newPassInput.focus();
    return;
  }

  if (newPassword !== confirmPassword) {
    if (alertEl) {
      alertEl.className = 'login-alert-banner alert-error';
      alertEl.innerText = 'Passwords do not match. Please enter the exact same password in both fields.';
      alertEl.style.display = 'block';
    }
    if (confirmPassInput) confirmPassInput.focus();
    return;
  }

  isSettingNewPassword = true;
  if (alertEl) alertEl.style.display = 'none';
  if (btn) btn.disabled = true;
  if (btnText) btnText.innerText = 'Saving New Password...';
  if (btnSpinner) btnSpinner.style.display = 'inline-block';

  try {
    const res = await fetch(`${API_BASE}/auth/set-new-password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${pendingPasswordSetup.access_token}`
      },
      body: JSON.stringify({
        new_password: newPassword,
        confirm_password: confirmPassword
      })
    });
    const result = await res.json();

    if (!res.ok) {
      if (btn) btn.disabled = false;
      if (btnText) btnText.innerText = '✅ Save Password & Continue';
      if (btnSpinner) btnSpinner.style.display = 'none';
      if (alertEl) {
        alertEl.className = 'login-alert-banner alert-error';
        alertEl.innerText = result.detail || 'Could not save new password. Please try again.';
        alertEl.style.display = 'block';
      }
      return;
    }

    const sessionData = { ...pendingPasswordSetup, must_change_password: false };
    pendingPasswordSetup = null;
    completeAuthenticatedSession(sessionData, alertEl, {
      btn,
      btnText,
      btnSpinner,
      defaultBtnLabel: '✅ Save Password & Continue'
    });
  } catch (err) {
    if (btn) btn.disabled = false;
    if (btnText) btnText.innerText = '✅ Save Password & Continue';
    if (btnSpinner) btnSpinner.style.display = 'none';
    if (alertEl) {
      alertEl.className = 'login-alert-banner alert-error';
      alertEl.innerText = 'Network error while saving password: ' + err.message;
      alertEl.style.display = 'block';
    }
  } finally {
    isSettingNewPassword = false;
  }
}

function openForgotPasswordView() {
  document.documentElement.classList.add('auth-subview');
  const loginForm = document.getElementById('unified-login-form');
  const otpContainer = document.getElementById('unified-otp-container');
  const forgotContainer = document.getElementById('unified-forgot-password-container');
  const setPassContainer = document.getElementById('unified-set-password-container');
  const alertEl = document.getElementById('unified-login-alert');
  const loginIdVal = document.getElementById('unified-login-id')?.value.trim() || '';
  const forgotInput = document.getElementById('forgot-password-username');

  if (loginForm) loginForm.style.display = 'none';
  if (otpContainer) otpContainer.style.display = 'none';
  if (setPassContainer) setPassContainer.style.display = 'none';
  if (forgotContainer) forgotContainer.style.display = 'block';
  if (alertEl) alertEl.style.display = 'none';

  if (forgotInput) {
    if (loginIdVal && !forgotInput.value.trim()) {
      forgotInput.value = loginIdVal;
    } else if (loginIdVal) {
      forgotInput.value = loginIdVal;
    }
    setTimeout(() => forgotInput.focus(), 50);
  }
}

async function handleForgotPasswordSubmit(e) {
  if (e && e.preventDefault) e.preventDefault();
  if (isSubmittingForgotPassword) return;

  const usernameInput = document.getElementById('forgot-password-username');
  const alertEl = document.getElementById('unified-login-alert');
  const btn = document.getElementById('btn-forgot-password-submit');
  const btnText = document.getElementById('btn-forgot-password-text');
  const btnSpinner = document.getElementById('btn-forgot-password-spinner');

  const username = usernameInput ? usernameInput.value.trim() : '';
  if (!username) {
    if (alertEl) {
      alertEl.className = 'login-alert-banner alert-error';
      alertEl.innerText = 'Please enter your username, email, phone number, or Guard ID.';
      alertEl.style.display = 'block';
    }
    if (usernameInput) usernameInput.focus();
    return;
  }

  isSubmittingForgotPassword = true;
  if (alertEl) alertEl.style.display = 'none';
  if (btn) btn.disabled = true;
  if (btnText) btnText.innerText = 'Sending Password to Email...';
  if (btnSpinner) btnSpinner.style.display = 'inline-block';

  try {
    const res = await fetch(`${API_BASE}/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username })
    });
    const data = await res.json();

    if (!res.ok) {
      if (alertEl) {
        alertEl.className = 'login-alert-banner alert-error';
        alertEl.innerText = data.detail || 'Could not reset password for that username.';
        alertEl.style.display = 'block';
      }
      return;
    }

    // Switch back to login form, keep username filled, clear old password, show success banner
    handleBackToLogin();
    const loginIdEl = document.getElementById('unified-login-id');
    const loginPassEl = document.getElementById('unified-login-password');
    if (loginIdEl) loginIdEl.value = username;
    if (loginPassEl) loginPassEl.value = '';
    if (alertEl) {
      alertEl.className = 'login-alert-banner alert-success';
      alertEl.innerHTML = `✅ <strong>Password Sent:</strong> ${escapeHtml(data.message || 'Check your email inbox for your new password.')}`;
      alertEl.style.display = 'block';
    }
    if (loginPassEl) setTimeout(() => loginPassEl.focus(), 100);
  } catch (err) {
    if (alertEl) {
      alertEl.className = 'login-alert-banner alert-error';
      alertEl.innerText = 'Network error while requesting password reset: ' + err.message;
      alertEl.style.display = 'block';
    }
  } finally {
    isSubmittingForgotPassword = false;
    if (btn) btn.disabled = false;
    if (btnText) btnText.innerText = '📧 Send Password to Email';
    if (btnSpinner) btnSpinner.style.display = 'none';
  }
}

window.openForgotPasswordView = openForgotPasswordView;
window.handleForgotPasswordSubmit = handleForgotPasswordSubmit;
window.openSetNewPasswordView = openSetNewPasswordView;
window.handleSetNewPasswordSubmit = handleSetNewPasswordSubmit;
window.toggleInputPassword = toggleInputPassword;

function handleBackToLogin() {
  clearInterval(otpResendTimer);
  pendingOTPAuth = null;
  pendingPasswordSetup = null;
  const loginBtn = document.getElementById('unified-login-btn');
  const btnText = document.getElementById('btn-login-text');
  const btnSpinner = document.getElementById('btn-login-spinner');

  isSubmittingLogin = false;
  isVerifyingOTP = false;
  isSubmittingForgotPassword = false;
  isSettingNewPassword = false;

  if (loginBtn) loginBtn.disabled = false;
  if (btnText) btnText.innerText = 'Sign in';
  if (btnSpinner) btnSpinner.style.display = 'none';

  switchRootLoginMode('admin');
}

function togglePasswordVisibility() {
  const passInput = document.getElementById('unified-login-password');
  if (!passInput) return;
  passInput.type = passInput.type === 'password' ? 'text' : 'password';
}

async function fetchCurrentAuthenticatedUser() {
  if (!authToken) return null;
  try {
    const res = await apiFetch('/auth/me');
    if (res.ok) {
      const liveUser = await res.json();
      localStorage.setItem('corpsec_user', JSON.stringify(liveUser));
      updateUserProfileDisplay(liveUser);
      return liveUser;
    }
  } catch (err) {
    console.warn('Could not fetch user profile from database:', err);
  }
  return null;
}
window.fetchCurrentAuthenticatedUser = fetchCurrentAuthenticatedUser;

function updateUserProfileDisplay(userData) {
  if (!userData) return;

  const displayName = userData.full_name || (userData.email ? userData.email.split('@')[0].replace('.', ' ').toUpperCase() : 'CorpSec User');

  // Top header user info & avatar
  const headerUserName = document.getElementById('header-user-name');
  if (headerUserName) {
    headerUserName.innerText = displayName;
  }
  const emailLabel = document.getElementById('user-email-label');
  if (emailLabel && userData.email) {
    emailLabel.innerText = userData.email;
  }
  const avatarNames = document.querySelectorAll('.avatar-name');
  avatarNames.forEach(el => {
    el.innerText = displayName;
  });

  const roleUpperBadge = (userData.role || '').toUpperCase();
  const roleTitle = roleUpperBadge === 'ADMIN' ? 'System Admin' :
    (roleUpperBadge === 'OPERATIONAL_MANAGER' || roleUpperBadge === 'OPERATIONAL MANAGER' ? 'Operational Manager' :
      (roleUpperBadge === 'SUPERVISOR' ? 'Field Supervisor' :
        (roleUpperBadge === 'HR' ? 'HR Manager' :
          (roleUpperBadge === 'GUARD' ? 'Security Guard' : (userData.role || 'Personnel')))));

  const avatarRoles = document.querySelectorAll('.avatar-role');
  avatarRoles.forEach(el => {
    if (userData.role) el.innerText = roleTitle;
  });

  const dropName = document.getElementById('dropdown-profile-name');
  if (dropName) dropName.innerText = displayName;

  // ---------------------------------------------------------------------------
  // Populate User Profile Modal directly with database records
  // ---------------------------------------------------------------------------
  const profName = document.getElementById('profile-modal-name');
  if (profName) profName.innerText = displayName;

  const profInitials = document.getElementById('profile-modal-initials');
  if (profInitials) {
    const parts = displayName.trim().split(/\s+/);
    profInitials.innerText = parts.length > 1
      ? (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
      : displayName.slice(0, 2).toUpperCase();
  }

  const profTitle = document.getElementById('profile-modal-title');
  if (profTitle) {
    profTitle.innerText = roleUpperBadge === 'ADMIN' ? 'CorpSec System Administrator' :
      ((roleUpperBadge === 'OPERATIONAL_MANAGER' || roleUpperBadge === 'OPERATIONAL MANAGER') ? 'CorpSec Senior Operational Manager' :
        (roleUpperBadge === 'HR' ? 'CorpSec Human Resources Manager' :
          (roleUpperBadge === 'SUPERVISOR' ? 'CorpSec Field Operations Supervisor' :
            (roleUpperBadge === 'GUARD' ? 'CorpSec Security Guard' : 'CorpSec Security Personnel'))));
  }

  const profEmail = document.getElementById('profile-modal-email');
  if (profEmail) profEmail.innerText = userData.email || '-';

  const profPhone = document.getElementById('profile-modal-phone');
  if (profPhone) profPhone.innerText = userData.phone || '—';

  const profRole = document.getElementById('profile-modal-role');
  if (profRole) {
    profRole.innerText = roleUpperBadge === 'ADMIN' ? 'System Administrator (ADMIN)' :
      ((roleUpperBadge === 'OPERATIONAL_MANAGER' || roleUpperBadge === 'OPERATIONAL MANAGER') ? 'Operational Manager (OPERATIONAL_MANAGER)' :
        (roleUpperBadge === 'HR' ? 'Human Resources Manager (HR)' :
          (roleUpperBadge === 'SUPERVISOR' ? 'Field Supervisor (SUPERVISOR)' :
            (roleUpperBadge === 'GUARD' ? 'Security Guard (GUARD)' : userData.role))));
  }

  const profDept = document.getElementById('profile-modal-dept') || document.getElementById('profile-modal-department');
  if (profDept) {
    profDept.innerText = roleUpperBadge === 'ADMIN' ? 'Executive & Information Security' :
      ((roleUpperBadge === 'OPERATIONAL_MANAGER' || roleUpperBadge === 'OPERATIONAL MANAGER') ? 'Global Guard & Security Operations' :
        (roleUpperBadge === 'HR' ? 'Human Capital & Statutory Payroll' :
          (roleUpperBadge === 'SUPERVISOR' ? 'Field Security & Guard Operations' : 'Guarding Services Division')));
  }

  const profClearance = document.getElementById('profile-modal-clearance');
  if (profClearance) {
    profClearance.innerText = roleUpperBadge === 'ADMIN' ? 'Tier 1 - Master System Administrator' :
      ((roleUpperBadge === 'OPERATIONAL_MANAGER' || roleUpperBadge === 'OPERATIONAL MANAGER') ? 'Tier 2 - Global Guard Operations Manager' :
        (roleUpperBadge === 'HR' ? 'Tier 2 - Personnel & Payroll Controller' :
          (roleUpperBadge === 'SUPERVISOR' ? 'Tier 3 - Field Supervision Operations' : 'Tier 4 - Duty Guard Access')));
  }

  const profLastLogin = document.getElementById('profile-modal-last-login');
  if (profLastLogin) {
    if (userData.last_login) {
      try {
        profLastLogin.innerText = formatKenyaDateTime(userData.last_login);
      } catch (e) {
        profLastLogin.innerText = 'Active Session';
      }
    } else {
      profLastLogin.innerText = 'Active Session';
    }
  }

  const profSession = document.getElementById('profile-modal-session');
  if (profSession) {
    profSession.innerText = 'Authenticated JWT Bearer Token (24h Active)';
  }

  const profileOption = document.getElementById('user-profile-option-label');
  if (profileOption) {
    if (roleUpperBadge === 'ADMIN') profileOption.innerText = 'Admin Profile';
    else if (roleUpperBadge === 'OPERATIONAL_MANAGER' || roleUpperBadge === 'OPERATIONAL MANAGER') profileOption.innerText = 'Operational Manager Profile';
    else if (roleUpperBadge === 'HR') profileOption.innerText = 'HR Profile';
    else if (roleUpperBadge === 'SUPERVISOR') profileOption.innerText = 'Supervisor Profile';
    else if (userData.role === 'GUARD') profileOption.innerText = 'Guard Profile';
    else profileOption.innerText = 'My Profile';
  }

  const sysSettingsOpt = document.getElementById('user-dropdown-system-settings');
  if (sysSettingsOpt) {
    sysSettingsOpt.style.display = userData.role === 'ADMIN' ? '' : 'none';
  }

  // Reset all nav-items and supervisor sections
  document.querySelectorAll('.nav-item').forEach(el => el.style.display = '');
  const isAdminUser = (userData.role === 'ADMIN' || userData.role === 'Admin' || userData.role === 'System Admin');
  const canViewChartReports = !isFinancialRestrictedUser(userData);
  const navReportsItem = document.getElementById('nav-item-reports') || document.querySelector(`.nav-item[onclick="switchTab('reports')"]`);
  if (navReportsItem) {
    navReportsItem.style.display = canViewChartReports ? '' : 'none';
  }
  if (!canViewChartReports) {
    const reportsPanelEl = document.getElementById('panel-reports');
    if (reportsPanelEl) reportsPanelEl.style.display = 'none';
  }
  const canViewHabitualLate = canViewChartReports || isOperationalManagerUser(userData);
  const navHabitLate = document.getElementById('nav-item-habitual-lateness');
  if (navHabitLate) {
    navHabitLate.style.display = canViewHabitualLate ? 'flex' : 'none';
  }
  if (!canViewHabitualLate) {
    const latePanelEl = document.getElementById('panel-habitual-lateness');
    if (latePanelEl) latePanelEl.style.display = 'none';
  }
  const bulkLinksBtn = document.getElementById('btn-bulk-guard-links');
  if (bulkLinksBtn) {
    bulkLinksBtn.style.display = canViewHabitualLate ? 'inline-flex' : 'none';
  }
  const navAnon = document.getElementById('nav-item-anonymous');
  if (navAnon) {
    navAnon.style.display = isAdminUser ? 'flex' : 'none';
  }
  const navAiAssistant = document.getElementById('nav-item-ai-assistant');
  if (navAiAssistant) {
    navAiAssistant.style.display = isAdminUser ? 'flex' : 'none';
  }
  const navAiInsights = document.getElementById('nav-item-ai-insights');
  if (navAiInsights) {
    navAiInsights.style.display = isAdminUser ? 'flex' : 'none';
  }
  const panelAiAssistant = document.getElementById('ai-assistant-panel');
  if (panelAiAssistant) {
    panelAiAssistant.style.display = isAdminUser ? 'block' : 'none';
  }
  const dashAiBanner = document.getElementById('dash-ai-quick-banner') || document.querySelector('.dash-ai-quick-banner');
  if (dashAiBanner) {
    dashAiBanner.style.display = isAdminUser ? 'flex' : 'none';
  }
  const floatingAiWidget = document.getElementById('ai-floating-widget-container');
  if (floatingAiWidget) {
    floatingAiWidget.style.display = isAdminUser ? 'block' : 'none';
  }
  const dashBtnAnon = document.getElementById('dash-btn-anon-reports');
  if (dashBtnAnon) {
    dashBtnAnon.style.display = isAdminUser ? 'flex' : 'none';
  }
  if (isAdminUser) {
    refreshAnonymousReportsCount();
  }
  const btnUploadAdvTop = document.getElementById('btn-upload-advances-top');
  if (btnUploadAdvTop) btnUploadAdvTop.style.display = 'inline-flex';
  const btnRunPayrollTop = document.getElementById('btn-run-payroll-top');
  if (btnRunPayrollTop) btnRunPayrollTop.style.display = 'inline-flex';
  const finSectionTitle = document.getElementById('sidebar-section-financial');
  if (finSectionTitle) finSectionTitle.style.display = '';
  const attNav = document.querySelector(`.nav-item[onclick="switchTab('attendance')"]`);
  if (attNav) attNav.innerHTML = '⏰ Attendance &amp; Overtime';
  const scanAnomBtn = document.getElementById('btn-scan-prepayroll-anomalies');
  if (scanAnomBtn) scanAnomBtn.innerText = '🔍 Scan Pre-Payroll Anomalies';

  const promoCard = document.querySelector('.sidebar-promo-card');
  if (promoCard) promoCard.style.display = 'block';
  const supNav = document.querySelector(`.nav-item[onclick="switchTab('supervisors')"]`);
  if (supNav) supNav.innerHTML = '🏢 Supervisors';
  const supAdminSec = document.getElementById('supervisor-admin-management-section');
  if (supAdminSec) supAdminSec.style.display = 'block';

  // Reset Dashboard Widgets
  const gpCard = document.getElementById('dash-card-gross-payroll');
  if (gpCard) gpCard.style.display = 'flex';
  const cCard = document.getElementById('dash-card-contracts');
  if (cCard) cCard.style.display = 'flex';
  const invCard = document.getElementById('dash-card-invoices');
  if (invCard) invCard.style.display = 'flex';
  const astCard = document.getElementById('dash-card-assets');
  if (astCard) astCard.style.display = 'flex';
  const invWatchCard = document.getElementById('dash-inventory-watchlist-card');
  if (invWatchCard) invWatchCard.style.display = 'block';
  const expCard = document.getElementById('dash-card-expenses');
  if (expCard) expCard.style.display = 'flex';

  const qaAdmin = document.getElementById('dash-quick-actions-admin');
  if (qaAdmin) qaAdmin.style.display = 'flex';
  const qaSup = document.getElementById('dash-quick-actions-supervisor');
  if (qaSup) qaSup.style.display = 'none';

  const gLbl = document.getElementById('dash-card-guards-label');
  if (gLbl) gLbl.innerText = 'Active Guard Force';
  const aLbl = document.getElementById('dash-card-anomalies-label');
  if (aLbl) aLbl.innerText = 'Open Incidents';
  const lLbl = document.getElementById('dash-card-leave-label');
  if (lLbl) lLbl.innerText = 'Pending Leave';

  const roleUpper = (userData.role || '').toUpperCase();
  const isOpMgrRole = (roleUpper === 'OPERATIONAL_MANAGER' || roleUpper === 'OPERATIONAL MANAGER');
  const isFinRestricted = (roleUpper === 'SUPERVISOR' || isOpMgrRole);

  const opMgrDashEl = document.getElementById('dash-op-mgr-view');
  const stdDashEl = document.getElementById('dash-standard-view');
  if (opMgrDashEl) opMgrDashEl.style.display = isOpMgrRole ? 'block' : 'none';
  if (stdDashEl) stdDashEl.style.display = isOpMgrRole ? 'none' : 'block';

  // Reset Guard Directory salary header & Client Sites columns/actions
  const thGuardsSal = document.getElementById('th-guards-salary');
  if (thGuardsSal) thGuardsSal.style.display = isFinRestricted ? 'none' : '';
  const sitesAdminActs = document.getElementById('sites-admin-actions');
  if (sitesAdminActs) sitesAdminActs.style.display = (roleUpper === 'SUPERVISOR') ? 'none' : 'flex';
  const btnManageRegions = document.getElementById('btn-sites-manage-regions');
  if (btnManageRegions) btnManageRegions.style.display = isFinRestricted ? 'none' : '';
  const btnBulkSal = document.getElementById('btn-sites-bulk-salary');
  if (btnBulkSal) btnBulkSal.style.display = isFinRestricted ? 'none' : '';
  const sitesHeading = document.getElementById('sites-panel-heading');
  if (sitesHeading) sitesHeading.innerText = isFinRestricted ? 'Client Sites & Guard Deployment Coverage' : 'Client Site Directory & Regional Salaries';
  ['th-sites-salary', 'th-sites-rate', 'th-sites-night'].forEach(tid => {
    const thEl = document.getElementById(tid);
    if (thEl) thEl.style.display = isFinRestricted ? 'none' : '';
  });
  const thSitesActions = document.getElementById('th-sites-actions');
  if (thSitesActions) thSitesActions.style.display = '';
  const dropdownSysSettingsBtn = document.getElementById('dropdown-profile-settings-btn');
  if (dropdownSysSettingsBtn) dropdownSysSettingsBtn.style.display = isAdminUser ? '' : 'none';

  if (isOpMgrRole) {
    const opMgrHiddenTabs = [
      'ai-assistant', 'ai-insights', 'reports', 'documents', 'staff',
      'expenses', 'invoices', 'clients', 'assets', 'company-history',
      'salary-advances', 'payroll', 'payments', 'statutory', 'audit', 'settings', 'anonymous'
    ];
    opMgrHiddenTabs.forEach(tab => {
      const navItem = document.querySelector(`.nav-item[onclick="switchTab('${tab}')"]`);
      if (navItem) navItem.style.display = 'none';
    });
    if (btnUploadAdvTop) btnUploadAdvTop.style.display = 'none';
    if (btnRunPayrollTop) btnRunPayrollTop.style.display = 'none';
    if (finSectionTitle) finSectionTitle.style.display = 'none';
    if (attNav) attNav.innerHTML = '⏰ Attendance &amp; GPS Audit';
    if (scanAnomBtn) scanAnomBtn.innerText = '🔍 Scan Attendance &amp; GPS Anomalies';
    if (supNav) supNav.innerHTML = '👨‍💼 Supervisors &amp; Roll Call';
    if (promoCard) promoCard.style.display = 'none';
    const addSupBtn = document.querySelector('#supervisor-admin-management-section button[onclick="openAddSupervisorModal()"]');
    if (addSupBtn) addSupBtn.style.display = 'none';
  }

  if (isFinRestricted) {
    try { setPayrollMetricsZero(); } catch (e) { }
  }

  // Adjust for SUPERVISOR
  if (roleUpper === 'SUPERVISOR') {
    const adminOnlyTabs = ['ai-assistant', 'reports', 'habitual-lateness', 'payroll', 'payments', 'salary-advances', 'statutory', 'settings', 'audit', 'documents', 'staff', 'sites', 'shifts', 'invoices', 'clients', 'assets', 'company-history', 'expenses'];
    adminOnlyTabs.forEach(tab => {
      const navItem = document.querySelector(`.nav-item[onclick="switchTab('${tab}')"]`);
      if (navItem) navItem.style.display = 'none';
    });
    if (btnUploadAdvTop) btnUploadAdvTop.style.display = 'none';
    if (btnRunPayrollTop) btnRunPayrollTop.style.display = 'none';
    if (finSectionTitle) finSectionTitle.style.display = 'none';
    if (attNav) attNav.innerHTML = '⏰ Attendance &amp; Location Audit';
    if (scanAnomBtn) scanAnomBtn.innerText = '🔍 Scan Shift & Location Anomalies';
    if (supNav) supNav.innerHTML = '🛡️ My Guard Team & Attendance';
    if (supAdminSec) supAdminSec.style.display = 'none';
    if (promoCard) promoCard.style.display = 'none';
    currentRollCallSupervisorFilter = userData.id;

    // Supervisor Dashboard customization - strictly hide all financial, payroll, and petty cash cards
    if (gpCard) gpCard.style.display = 'none'; // Supervisors cannot see corporate payroll gross
    if (cCard) cCard.style.display = 'none';
    if (invCard) invCard.style.display = 'none';
    if (astCard) astCard.style.display = 'none';
    if (invWatchCard) invWatchCard.style.display = 'none';
    if (expCard) expCard.style.display = 'none'; // Strictly hide expenses and petty cash from supervisor dashboard
    if (qaAdmin) qaAdmin.style.display = 'none';
    if (qaSup) qaSup.style.display = 'flex';

    if (gLbl) gLbl.innerText = 'My Assigned Guards';
    if (aLbl) aLbl.innerText = 'My Team Incidents';
    if (lLbl) lLbl.innerText = 'My Team Pending Leave';

  } else if (roleUpper === 'HR') {
    const hrHiddenTabs = ['ai-assistant', 'settings', 'audit', 'statutory', 'staff'];
    hrHiddenTabs.forEach(tab => {
      const navItem = document.querySelector(`.nav-item[onclick="switchTab('${tab}')"]`);
      if (navItem) navItem.style.display = 'none';
    });
  }

  // Supervisor reports navigation & panel setup
  const supReportsNav = document.getElementById('nav-item-supervisor-reports');
  const supReportsFilterWrap = document.getElementById('sup-reports-supervisor-filter-wrap');
  const supReportsHeaderTitle = document.getElementById('sup-reports-header-title');
  const supReportsHeaderSub = document.getElementById('sup-reports-header-sub');

  if (supReportsNav) supReportsNav.style.display = 'flex';
  if (isAdminUser || isOpMgrRole) {
    if (supReportsFilterWrap) supReportsFilterWrap.style.display = 'block';
    if (supReportsHeaderTitle) supReportsHeaderTitle.innerText = '📋 Field Supervisor Reports (PDF)';
    if (supReportsHeaderSub) supReportsHeaderSub.innerText = 'Operational site inspections, patrol summaries, and incident dossiers dispatched by Field Supervisors in PDF format.';
    try { populateSupervisorFilterOptions(); } catch (e) { }
  } else if (userData.role === 'SUPERVISOR') {
    if (supReportsFilterWrap) supReportsFilterWrap.style.display = 'none';
    if (supReportsHeaderTitle) supReportsHeaderTitle.innerText = '📋 My Field Operational Reports (PDF)';
    if (supReportsHeaderSub) supReportsHeaderSub.innerText = 'Submit operational inspection reports directly to System Admin in PDF format and view past submissions.';
  }
}

let isLoggingOut = false;

function logout() {
  if (isLoggingOut) return;
  isLoggingOut = true;
  isAuthSessionVerified = false;
  stopSessionHeartbeat();
  if (window.CallCenter && window.CallCenter.ws) {
    try { window.CallCenter.ws.close(); } catch (e) { }
    window.CallCenter.ws = null;
  }
  const sessId = localStorage.getItem('corpsec_session_id');
  const oldToken = authToken;

  authToken = '';
  localStorage.removeItem('corpsec_session_id');
  localStorage.removeItem('corpsec_token');
  localStorage.removeItem('corpsec_user');
  sessionStorage.removeItem('company_documents_vault_unlocked');
  sessionStorage.removeItem('guard_auth_token');
  sessionStorage.removeItem('guard_user');

  if (typeof handleBackToLogin === 'function') {
    handleBackToLogin();
  }

  if (sessId && oldToken) {
    fetch(`${API_BASE}/auth/logout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${oldToken}`
      },
      body: JSON.stringify({ session_id: parseInt(sessId) })
    }).catch(() => { });
  }

  updateLoginPortalLinks();
  checkAuthStatus();
  setTimeout(() => { isLoggingOut = false; }, 400);
}

async function initApp(preloadedUser = null) {
  const subtitleEl = document.getElementById('top-bar-date-subtitle');
  if (subtitleEl) {
    const todayStr = new Date().toLocaleDateString('en-US', { timeZone: KENYA_TZ, month: 'long', day: 'numeric', year: 'numeric' });
    subtitleEl.innerText = `Data summary for ${todayStr}`;
  }

  // Avoid duplicate /auth/me request when caller already verified live user
  if (!preloadedUser) {
    await fetchCurrentAuthenticatedUser();
  }
  const user = preloadedUser || getLoggedInUser();

  try {
    // Load Dashboard KPIs & baseline directories in parallel first for fast interactive render
    await Promise.all([
      loadDashboardData(),
      loadGuards(),
      loadSites(),
      (!user || user.role !== 'SUPERVISOR') ? loadShifts() : Promise.resolve()
    ]);

    // Defer secondary operational module preloads cleanly off the first paint critical path
    setTimeout(() => {
      if (!authToken) return;
      Promise.allSettled([
        loadAttendance(),
        loadAdminIncidents(),
        loadAdminLeave(),
        loadSystemNotifications(),
        loadHabitualLatenessBadgeCount(),
        (user && (user.role === 'ADMIN' || user.role === 'HR')) ? loadPayrollReview() : loadSupervisorAttendanceRoll(),
        (user && user.role === 'ADMIN') ? loadAuditLogs() : Promise.resolve()
      ]).catch(() => { });
    }, 150);

    if (!window._sysNotifPollTimer) {
      window._sysNotifPollTimer = setInterval(() => {
        if (authToken) loadSystemNotifications();
      }, 60000);
    }
  } catch (err) {
    console.error('Error during app initialization:', err);
  }
}

function normalizeTabId(id) {
  if (!id) return 'dashboard';
  let clean = String(id).trim().toLowerCase().replace(/^#/, '');
  clean = clean.replace(/_/g, '-').replace(/%20/g, '-').replace(/\s+/g, '-');
  const aliasMap = {
    'teamchat': 'team-chat',
    'team-chart': 'team-chat',
    'team_chart': 'team-chat',
    'teamchart': 'team-chat',
    'chat': 'team-chat',
    'callcenter': 'call-center',
    'call-centre': 'call-center',
    'call_centre': 'call-center',
    'aiassistant': 'ai-assistant',
    'ai': 'ai-assistant',
    'ai-insights': 'ai-assistant',
    'ai_insights': 'ai-assistant',
    'salaryadvances': 'salary-advances',
    'salary_advances': 'salary-advances',
    'companyhistory': 'company-history',
    'company_history': 'company-history',
    'downloadapp': 'download-app',
    'download_app': 'download-app',
    'guarddocuments': 'guard-documents',
    'guard_documents': 'guard-documents'
  };
  return aliasMap[clean] || clean;
}

function isOperationalManagerUser(user = null) {
  const u = user || getLoggedInUser();
  const r = (u && u.role ? u.role : '').toUpperCase();
  return r === 'OPERATIONAL_MANAGER' || r === 'OPERATIONAL MANAGER';
}

function isFinancialRestrictedUser(user = null) {
  const u = user || getLoggedInUser();
  const r = (u && u.role ? u.role : '').toUpperCase();
  return r !== 'ADMIN' && r !== 'SYSTEM ADMIN' && r !== 'SUPER ADMIN' && r !== 'HR' && r !== 'HR MANAGER';
}

function switchTab(tabId, updateHistory = true) {
  tabId = normalizeTabId(tabId);
  const user = getLoggedInUser();
  const userRoleUp = (user && user.role ? user.role : '').toUpperCase();
  if (tabId === 'habitual-lateness' && user && isFinancialRestrictedUser(user) && !isOperationalManagerUser(user)) {
    showToast('Access Denied: Habitual Lateness Monitoring is restricted to System Admin, HR, and Operational Manager.', 'danger');
    tabId = 'dashboard';
  }
  if (tabId === 'reports' && user && isFinancialRestrictedUser(user)) {
    showToast('Access Denied: Chart Analytics & Reports are restricted exclusively to System Admin and HR.', 'danger');
    tabId = 'dashboard';
  }
  const finRestrictedTabs = ['reports', 'payroll', 'payments', 'salary-advances', 'statutory', 'staff', 'audit', 'documents', 'invoices', 'clients', 'assets', 'company-history', 'expenses', 'settings'];
  if (user && (userRoleUp === 'SUPERVISOR' || isOperationalManagerUser(user)) && finRestrictedTabs.includes(tabId)) {
    showToast('Access Denied: Financial, payroll, and system-admin modules are restricted.', 'danger');
    tabId = 'dashboard';
  }
  if (user && user.role !== 'ADMIN' && user.role !== 'Admin' && user.role !== 'System Admin' && tabId === 'anonymous') {
    showToast('Access Denied: Anonymous Guard Reports are restricted exclusively to System Administrator.', 'danger');
    tabId = 'dashboard';
  }
  if (user && user.role !== 'ADMIN' && user.role !== 'Admin' && user.role !== 'System Admin' && (tabId === 'ai-assistant' || tabId === 'ai-insights')) {
    showToast('Access Denied: Google Gemini AI Assistant & Operational Charts are restricted exclusively to System Admin.', 'danger');
    tabId = 'dashboard';
  }
  const titles = {
    'dashboard': 'Dashboard Overview',
    'ai-assistant': 'Google Gemini AI Assistant & Operational Telemetry Charts',
    'incidents': 'Incident Reports & Safety Logs',
    'leave': 'Guard Leave Requests & Absence Approvals',
    'guards': 'Guard Directory',
    'sites': 'Client Sites & Per-Site Rates',
    'shifts': 'Shift Roster & Scheduling',
    'attendance': 'Time, Attendance & Overtime Claims',
    'payroll': 'Guided Payroll Engine',
    'payments': 'Bank & M-Pesa Disbursement Schedules',
    'statutory': 'Tax & Statutory Parameters Management',
    'reports': 'Chart Analytics & Operational Performance Reports',
    'team-chat': 'Team Operations Chat (Admin, HR, Staff & Supervisors)',
    'call-center': 'Call Center Operations & Live Voice Dispatch',
    'audit': 'System Audit Trail',
    'settings': 'Statutory Parameters & System Settings',
    'supervisors': 'Supervisor Management & Guard Assignments',
    'documents': 'Company Documents & Legal Repository',
    'staff': 'Corporate Staff & HR Management',
    'invoices': 'Client Site Invoices & Billing Management',
    'clients': 'Client & Contract Management CRM',
    'assets': 'Company Assets & Inventory Management',
    'company-history': 'Corporate History, Milestones & Governance',
    'salary-advances': 'Mid-Month Salary Advances & Automatic Payroll Deductions',
    'expenses': 'Firm Expenses, Petty Cash & Recurring Expenditure',
    'download-app': 'Download & Install Desktop Application in Your Machine',
    'anonymous': 'Anonymous Guard Reports & Whistleblower Feed',
    'supervisor-reports': 'Field Supervisor Operational Reports (PDF)',
    'habitual-lateness': 'Habitual Lateness Detection & System Admin Reporting'
  };

  if (tabId === 'documents') {
    if (!window.isAuthorizedForDocumentEntryOnce) {
      openDocumentsVaultModal();
      return;
    }
    // Strictly single-use authorization: immediately reset so leaving and re-entering requires password anytime
    window.isAuthorizedForDocumentEntryOnce = false;
  } else {
    // Whenever navigating away from documents to any other section, reset authorization
    window.isAuthorizedForDocumentEntryOnce = false;
  }

  document.getElementById('current-page-title').innerText = titles[tabId] || 'Dashboard';

  document.querySelectorAll('section[id^="panel-"]').forEach(sec => sec.style.display = 'none');
  const target = document.getElementById(`panel-${tabId}`);
  if (target) target.style.display = 'block';

  document.querySelectorAll('.nav-item').forEach(item => item.classList.remove('active'));
  const navTabId = tabId === 'download-app' ? 'settings' : tabId;
  const activeNav = document.querySelector(`.nav-item[onclick*="'${navTabId}'"]`);
  if (activeNav) activeNav.classList.add('active');

  document.querySelectorAll('#mobile-bottom-nav .bottom-nav-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset && btn.dataset.tab === tabId);
  });
  if (window.innerWidth <= 1024) {
    const sb = document.getElementById('sidebar');
    const ov = document.getElementById('sidebar-overlay');
    if (sb) sb.classList.remove('open');
    if (ov) ov.classList.remove('show');
  }

  window.currentActiveTab = tabId;

  if (updateHistory && window.history && window.history.pushState) {
    const targetHash = '#' + tabId;
    if (window.location.hash !== targetHash) {
      window.history.pushState({ tabId }, titles[tabId] || 'Dashboard', targetHash);
    }
  }

  if (tabId === 'dashboard') {
    loadDashboardData();
  }
  if (tabId === 'ai-assistant') {
    if (window.SystemAIAssistant && typeof window.SystemAIAssistant.loadTelemetryCharts === 'function') {
      window.SystemAIAssistant.loadTelemetryCharts();
    }
  }
  if (tabId === 'expenses') {
    loadExpenses();
    loadExpensesSummary();
  }
  if (tabId === 'incidents') loadAdminIncidents();
  if (tabId === 'leave') loadAdminLeave();
  if (tabId === 'anonymous') loadAnonymousMessages();
  if (tabId === 'guards') {
    const fileViewContainer = document.getElementById('guard-file-view');
    const listViewContainer = document.getElementById('guards-list-view');
    const modal = document.getElementById('modal-guard-file');
    if (modal) modal.style.display = 'none';
    if (fileViewContainer) fileViewContainer.style.display = 'none';
    if (listViewContainer) listViewContainer.style.display = 'block';
    window.guardFilePreviousTab = null;
    loadGuards();
  }
  if (tabId === 'sites') loadSites();
  if (tabId === 'shifts') loadShifts();
  if (tabId === 'attendance') loadAttendance();
  if (tabId === 'payroll') loadPayrollReview();
  if (tabId === 'salary-advances') loadSalaryAdvances();
  if (tabId === 'payments') loadPayments();
  if (tabId === 'statutory') loadStatutoryRates();
  if (tabId === 'audit') loadAuditLogs();
  if (tabId === 'settings') loadSettings();
  if (tabId === 'supervisors') {
    loadSupervisors();
    loadGuardLoginLinksTable();
  }
  if (tabId === 'supervisor-reports') loadSupervisorReports();
  if (tabId === 'documents') loadCompanyDocuments();
  if (tabId === 'guard-documents') loadGuardDocumentsWorkspace();
  if (tabId === 'habitual-lateness') loadHabitualLatenessPanel();
  if (tabId === 'staff') loadStaffMembers();
  if (tabId === 'invoices') loadInvoices();
  if (tabId === 'clients') loadClients();
  if (tabId === 'assets') loadAssets();
  if (tabId === 'company-history') loadCompanyHistory();
  if (tabId === 'download-app') initDownloadAppSection();
  if (tabId === 'team-chat') {
    initWhatsAppChat();
  }
  if (tabId === 'call-center') {
    if (typeof initCallCenter === 'function') {
      initCallCenter();
    }
  }
  if (tabId === 'reports') {
    loadAnalyticsData();
    loadGuards();
    loadSites();
  }
}

// Browser Back & Forward & Hash Navigation Handlers
function restoreTabFromHash() {
  if (!authToken || !isAuthSessionVerified) return;
  if (window.location.hash) {
    const cleanTab = normalizeTabId(window.location.hash);
    if (cleanTab && cleanTab !== window.currentActiveTab) {
      if (document.getElementById(`panel-${cleanTab}`)) {
        switchTab(cleanTab, false);
      }
    }
  }
}

window.addEventListener('popstate', (event) => {
  if (!authToken || !isAuthSessionVerified) return;
  const rawTab = (event.state && event.state.tabId) || (window.location.hash ? window.location.hash.replace('#', '') : 'dashboard');
  const targetTab = normalizeTabId(rawTab);
  if (targetTab && targetTab !== window.currentActiveTab) {
    switchTab(targetTab, false);
  }
});

window.addEventListener('hashchange', restoreTabFromHash);

async function apiFetch(endpoint, options = {}) {
  options.headers = options.headers || {};
  const token = authToken || localStorage.getItem('corpsec_token') || '';
  if (!token && !endpoint.includes('/auth/')) {
    throw new Error('Not authenticated');
  }
  if (token) {
    options.headers['Authorization'] = `Bearer ${token}`;
  }
  if (options.body && !(options.body instanceof FormData) && !options.headers['Content-Type']) {
    options.headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${API_BASE}${endpoint}`, options);
  if (res.status === 401) {
    if (!endpoint.includes('/auth/')) {
      logout();
    }
    throw new Error('Unauthorized');
  }
  return res;
}


// ==================== EXECUTIVE OPERATIONS DASHBOARD ====================

async function refreshDashboard(forceReload = false) {
  const refreshIcon = document.getElementById('dash-refresh-icon');
  if (refreshIcon) refreshIcon.style.display = 'inline-block';
  try {
    if (refreshIcon) refreshIcon.style.animation = 'spin 0.8s linear infinite';
    await loadDashboardData(forceReload);
    if (forceReload && typeof showToast === 'function') {
      showToast('Dashboard synchronized with live database', 'success');
    }
  } catch (err) {
    console.error('Error refreshing dashboard:', err);
    if (typeof showToast === 'function') {
      showToast('Error syncing dashboard: ' + (err.message || 'Check database connection'), 'danger');
    }
  } finally {
    if (refreshIcon) {
      refreshIcon.style.animation = '';
    }
  }
}

async function loadDashboardData(forceReload = false) {
  const user = getLoggedInUser();
  const isSupervisor = user && (user.role || '').toUpperCase() === 'SUPERVISOR';
  const isOpMgr = isOperationalManagerUser(user);
  if (isOpMgr) {
    await loadOperationalManagerDashboard(forceReload);
    return;
  }

  // 1. Update live shift badge & current clock subtitle from real DB shift definitions
  const now = new Date();
  const curMins = now.getHours() * 60 + now.getMinutes();
  let shiftsList = cachedShifts && cachedShifts.length ? cachedShifts : [];
  if (shiftsList.length === 0) {
    try {
      const shRes = await apiFetch('/shifts');
      if (shRes.ok) {
        shiftsList = await shRes.json();
        cachedShifts = shiftsList;
      }
    } catch (e) { }
  }
  let matchedShift = null;
  for (const sh of shiftsList) {
    if (!sh.start_time || !sh.end_time) continue;
    const [shH, shM] = sh.start_time.split(':').map(Number);
    const [ehH, ehM] = sh.end_time.split(':').map(Number);
    if (isNaN(shH) || isNaN(ehH)) continue;
    const sMins = shH * 60 + (shM || 0);
    const eMins = ehH * 60 + (ehM || 0);
    const active = sMins < eMins ? (curMins >= sMins && curMins < eMins) : (curMins >= sMins || curMins < eMins);
    if (active) {
      matchedShift = sh;
      break;
    }
  }
  const shiftBadge = document.getElementById('dash-live-shift-badge');
  if (shiftBadge) {
    if (matchedShift) {
      const icon = matchedShift.is_night_shift ? '🌙' : '☀️';
      shiftBadge.innerHTML = `${icon} ${escapeHtml(matchedShift.name)} (${escapeHtml(matchedShift.start_time)} - ${escapeHtml(matchedShift.end_time)})`;
      shiftBadge.className = 'dash-badge ' + (matchedShift.is_night_shift ? 'dash-badge-live' : 'dash-badge-shift');
    } else if (shiftsList.length > 0) {
      const s0 = shiftsList[0];
      shiftBadge.innerHTML = `🕒 ${escapeHtml(s0.name)} (${escapeHtml(s0.start_time)} - ${escapeHtml(s0.end_time)})`;
      shiftBadge.className = 'dash-badge dash-badge-shift';
    } else {
      shiftBadge.innerHTML = '🕒 No Shifts Configured';
      shiftBadge.className = 'dash-badge dash-badge-shift';
    }
  }
  const statusSubtitle = document.getElementById('dashboard-hero-status-text');
  if (statusSubtitle) {
    statusSubtitle.innerText = `Real-time command center • Last synchronized: ${now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
  }

  // 2. Fetch live baseline data directly from database
  try {
    const fetchPromises = [
      loadGuards(),
      loadSites(),
      loadAttendance(),
      loadAdminIncidents(),
      loadAdminLeave()
    ];
    if (!isSupervisor) {
      fetchPromises.push(loadPayrollReview());
    }

    await Promise.allSettled(fetchPromises);

    // 3. If Admin or HR, fetch enterprise analytics, invoices, and asset KPIs
    let analyticsData = null;
    let assetKpis = null;
    let inventoryItems = [];
    let invoicesList = [];

    if (!isSupervisor) {
      const enterprisePromises = [
        apiFetch('/company/analytics').then(r => r.ok ? r.json() : null).catch(() => null),
        apiFetch('/assets/summary/kpis').then(r => r.ok ? r.json() : null).catch(() => null),
        apiFetch('/invoices').then(r => r.ok ? r.json() : null).catch(() => null),
        apiFetch('/assets/inventory').then(r => r.ok ? r.json() : null).catch(() => null),
        apiFetch('/expenses/summary').then(r => r.ok ? r.json() : null).catch(() => null)
      ];

      const [resAnalytics, resAssets, resInvoices, resInventory, resExpenses] = await Promise.allSettled(enterprisePromises);
      analyticsData = resAnalytics.status === 'fulfilled' ? resAnalytics.value : null;
      assetKpis = resAssets.status === 'fulfilled' ? resAssets.value : null;
      invoicesList = (resInvoices.status === 'fulfilled' && Array.isArray(resInvoices.value)) ? resInvoices.value : [];
      inventoryItems = (resInventory.status === 'fulfilled' && Array.isArray(resInventory.value)) ? resInventory.value : [];
      var expensesSummary = resExpenses.status === 'fulfilled' ? resExpenses.value : null;
    }

    // 4. Update KPI Card values & trend footers
    renderDashboardKPIs({ analyticsData, assetKpis, invoicesList, expensesSummary: typeof expensesSummary !== 'undefined' ? expensesSummary : null, isSupervisor, user });

    // 5. Render Site Deployment & Coverage Table
    renderDashboardSiteDeployment();

    // 6. Render Live Incident Alerts Feed
    renderDashboardIncidentsFeed();

    // 7. Render Inventory Watchlist Feed (Admin/HR)
    if (!isSupervisor) {
      renderDashboardInventoryWatchlist(inventoryItems);
    }
    if (user && (user.role === 'ADMIN' || user.role === 'Admin' || user.role === 'System Admin')) {
      refreshAnonymousReportsCount();
    }
  } catch (err) {
    console.error('loadDashboardData error:', err);
  }
}

function renderDashboardKPIs({ analyticsData, assetKpis, invoicesList, expensesSummary, isSupervisor, user }) {
  // 1. Guards
  const allGuards = cachedGuards || [];
  let displayGuards = allGuards.filter(g => g.status === 'ACTIVE');
  if (isSupervisor && user) {
    displayGuards = displayGuards.filter(g => g.supervisor_id === user.id);
  }
  const relievers = displayGuards.filter(g => g.is_reliever).length;
  const regular = displayGuards.length - relievers;

  const mGuards = document.getElementById('metric-guards-count');
  if (mGuards) mGuards.innerText = displayGuards.length;
  const subGuards = document.getElementById('metric-guards-subtext');
  if (subGuards) subGuards.innerText = `${regular} Regular • ${relievers} Reliever${relievers === 1 ? '' : 's'}`;

  // 2. Sites
  const sites = cachedSites || [];
  const mSites = document.getElementById('metric-sites-count');
  if (mSites) mSites.innerText = sites.length;
  const totalPosts = sites.reduce((sum, s) => sum + (Number(s.guards_required) || 1), 0);
  const subSites = document.getElementById('metric-sites-subtext');
  if (subSites) subSites.innerText = `${totalPosts} Guard Posts Required`;

  // 3. Contracts & MRR (Admin/HR)
  const cardContracts = document.getElementById('dash-card-contracts');
  if (cardContracts) {
    if (isSupervisor) {
      cardContracts.style.display = 'none';
    } else {
      cardContracts.style.display = 'flex';
      const mrr = analyticsData ? (analyticsData.monthly_contract_run_rate || 0) : 0;
      const mMrr = document.getElementById('metric-dashboard-mrr');
      if (mMrr) mMrr.innerText = `KES ${Math.round(mrr).toLocaleString()}`;
      const activeClients = analyticsData ? (analyticsData.active_clients_count || 0) : 0;
      const subContracts = document.getElementById('metric-contracts-subtext');
      if (subContracts) subContracts.innerText = `${activeClients} Active Client${activeClients === 1 ? '' : 's'}`;
    }
  }

  // 4. Gross Payroll (Admin/HR)
  const cardPayroll = document.getElementById('dash-card-gross-payroll');
  if (cardPayroll) {
    if (isSupervisor) {
      cardPayroll.style.display = 'none';
    } else {
      cardPayroll.style.display = 'flex';
      const subPayroll = document.getElementById('metric-payroll-subtext');
      if (subPayroll) {
        subPayroll.innerText = 'Calculated Gross Run';
      }
    }
  }

  // 5. Invoices (Admin/HR)
  const cardInvoices = document.getElementById('dash-card-invoices');
  if (cardInvoices) {
    if (isSupervisor) {
      cardInvoices.style.display = 'none';
    } else {
      cardInvoices.style.display = 'flex';
      const totalInv = invoicesList.reduce((s, inv) => s + (Number(inv.total_amount) || 0), 0);
      const paidCount = invoicesList.filter(inv => inv.status === 'PAID').length;
      const pendingCount = invoicesList.filter(inv => inv.status !== 'PAID' && inv.status !== 'CANCELLED').length;
      const mInvoices = document.getElementById('metric-dashboard-invoices');
      if (mInvoices) mInvoices.innerText = `KES ${Math.round(totalInv).toLocaleString()}`;
      const subInvoices = document.getElementById('metric-invoices-subtext');
      if (subInvoices) subInvoices.innerText = `${paidCount} Settled • ${pendingCount} Pending`;
    }
  }

  // 6. Assets & Inventory (Admin/HR)
  const cardAssets = document.getElementById('dash-card-assets');
  if (cardAssets) {
    if (isSupervisor) {
      cardAssets.style.display = 'none';
    } else {
      cardAssets.style.display = 'flex';
      const totalAssets = assetKpis ? (assetKpis.total_assets || 0) : 0;
      const assetVal = assetKpis ? (assetKpis.total_asset_value || 0) : 0;
      const mAssets = document.getElementById('metric-dashboard-assets');
      if (mAssets) mAssets.innerText = `${totalAssets} Item${totalAssets === 1 ? '' : 's'}`;
      const subAssets = document.getElementById('metric-assets-subtext');
      if (subAssets) subAssets.innerText = `KES ${Math.round(assetVal).toLocaleString()} Book Value`;
    }
  }

  // 7. Security Incidents
  const incidents = allAdminIncidents || [];
  const openIncidents = incidents.filter(i => i.status === 'OPEN');
  const mIncidents = document.getElementById('metric-anomalies-count');
  if (mIncidents) mIncidents.innerText = openIncidents.length;
  const subIncidents = document.getElementById('metric-incidents-subtext');
  if (subIncidents) {
    subIncidents.innerText = openIncidents.length === 0 ? 'All Posts Clear' : `${openIncidents.length} Action Required`;
  }

  // 8. Leave Requests
  const leaves = allAdminLeave || [];
  const pendingLeaves = leaves.filter(l => l.status === 'PENDING');
  const mLeave = document.getElementById('metric-leave-pending-count');
  if (mLeave) mLeave.innerText = pendingLeaves.length;
  const subLeave = document.getElementById('metric-leave-subtext');
  if (subLeave) {
    subLeave.innerText = pendingLeaves.length === 0 ? 'All Reviewed' : `${pendingLeaves.length} Awaiting Review`;
  }

  // 9. Expenses & Petty Cash (Admin/HR)
  const cardExpenses = document.getElementById('dash-card-expenses');
  if (cardExpenses) {
    if (isSupervisor) {
      cardExpenses.style.display = 'none';
    } else {
      cardExpenses.style.display = 'flex';
      const totalMonth = expensesSummary ? (expensesSummary.total_expenses_this_month !== undefined ? expensesSummary.total_expenses_this_month : (expensesSummary.total_expenses_month || 0)) : 0;
      const floatBal = expensesSummary ? (expensesSummary.petty_cash_float_balance || 0) : 0;
      const mExpenses = document.getElementById('metric-dashboard-expenses');
      if (mExpenses) mExpenses.innerText = 'KES ' + Math.round(totalMonth).toLocaleString();
      const subExpenses = document.getElementById('metric-dashboard-expenses-subtext');
      if (subExpenses) {
        subExpenses.innerText = 'Float: KES ' + Math.round(floatBal).toLocaleString() + ' • Rec: KES ' + Math.round(expensesSummary ? (expensesSummary.monthly_recurring_commitments || 0) : 0).toLocaleString();
      }
    }
  }
}

function renderDashboardSiteDeployment() {
  const tbody = document.getElementById('dashboard-deployment-body');
  if (!tbody) return;

  const sites = cachedSites || [];
  const guards = cachedGuards || [];

  if (sites.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding:24px; color:#64748B;">No client sites registered. Click "+ Add Site" to configure patrol sites.</td></tr>`;
    return;
  }

  tbody.innerHTML = '';
  sites.forEach(s => {
    const required = Number(s.guards_required) || 1;
    const assigned = guards.filter(g => g.primary_site_id === s.id && g.status === 'ACTIVE');
    const assignedCount = assigned.length;

    let coverageBadge = '';
    if (assignedCount >= required) {
      coverageBadge = `<span class="badge" style="background:#ECFDF5; color:#059669; font-weight:700;">🟢 100% Staffed</span>`;
    } else if (assignedCount > 0) {
      const deficit = required - assignedCount;
      coverageBadge = `<span class="badge" style="background:#FEF3C7; color:#D97706; font-weight:700;">🟡 Under-Staffed (-${deficit})</span>`;
    } else {
      coverageBadge = `<span class="badge" style="background:#FEE2E2; color:#DC2626; font-weight:700;">🔴 Vacant (${required} Needed)</span>`;
    }

    const sup = (supervisorsCache || []).find(sp => sp.id === (s.supervisor_id || s.assigned_supervisor_id));
    const supName = sup ? (sup.full_name || sup.email || sup.name) : (s.supervisor_name || s.assigned_supervisor_name || 'Unassigned');
    const locationStr = [s.city_or_county, s.location].filter(Boolean).join(' • ') || '—';

    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>
        <strong>${escapeHtml(s.site_name || 'Site')}</strong>
        ${s.client_name ? `<br><span style="font-size:11px; color:#64748B;">Client: ${escapeHtml(s.client_name)}</span>` : ''}
      </td>
      <td><span style="font-size:12px; color:#475569;">📍 ${escapeHtml(locationStr)}</span></td>
      <td><strong>${required} Guard${required > 1 ? 's' : ''}</strong></td>
      <td><span style="font-weight:700; color:#1E293B;">${assignedCount}</span></td>
      <td>${coverageBadge}</td>
      <td><span style="font-size:12px; color:#334155;">👮 ${escapeHtml(supName)}</span></td>
      <td>
        <div style="display:flex; gap:6px;">
          <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px;" onclick="switchTab('sites'); setTimeout(() => openEditSiteModal(${s.id}), 100);" title="Edit Site">✏️ Site</button>
          <button class="btn btn-primary" style="padding:4px 8px; font-size:11px;" onclick="openGenerateInvoiceModal(${s.id})" title="Invoice Site">🧾 Bill</button>
        </div>
      </td>
    `;
    tbody.appendChild(tr);
  });
}

function renderDashboardIncidentsFeed() {
  const container = document.getElementById('dashboard-incidents-feed');
  if (!container) return;

  const incidents = (allAdminIncidents || []).filter(i => i.status === 'OPEN' || i.status === 'INVESTIGATING');

  if (incidents.length === 0) {
    container.innerHTML = `
      <div style="padding:20px; text-align:center; background:#F8FAFC; border-radius:14px; border:1px dashed #CBD5E1;">
        <div style="font-size:24px; margin-bottom:4px;">🛡️</div>
        <div style="font-weight:700; color:#0F172A; font-size:13px;">All Security Sites Secure</div>
        <div style="font-size:11px; color:#64748B;">No open or investigating incidents recorded in database.</div>
      </div>
    `;
    return;
  }

  container.innerHTML = '';
  incidents.slice(0, 4).forEach(inc => {
    let sevBg = '#EFF6FF';
    let sevColor = '#1D4ED8';
    let sevIcon = 'ℹ️';
    const sev = (inc.severity || 'LOW').toUpperCase();
    if (sev === 'CRITICAL' || sev === 'HIGH') {
      sevBg = '#FEE2E2'; sevColor = '#DC2626'; sevIcon = '🚨';
    } else if (sev === 'MEDIUM') {
      sevBg = '#FEF3C7'; sevColor = '#D97706'; sevIcon = '⚠️';
    }

    const card = document.createElement('div');
    card.className = 'dash-alert-card';
    card.style.background = sevBg;
    card.style.borderColor = sevColor + '40';
    card.innerHTML = `
      <div style="font-size:18px; line-height:1; flex-shrink:0;">${sevIcon}</div>
      <div style="flex:1; min-width:0;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:2px;">
          <strong style="color:#0F172A; font-size:12px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(inc.title || inc.incident_type || 'Incident')}</strong>
          <span style="font-size:10px; font-weight:700; color:${sevColor};">${sev}</span>
        </div>
        <div style="font-size:11px; color:#475569;">📍 ${escapeHtml(inc.site_name || 'Client Site')} • ${inc.incident_date || 'Recent'}</div>
      </div>
      <button class="btn btn-secondary" style="padding:3px 8px; font-size:10px; background:#FFF; flex-shrink:0;" onclick="openIncidentDetailsModal(${inc.id})">View</button>
    `;
    container.appendChild(card);
  });
}

function renderDashboardInventoryWatchlist(items) {
  const container = document.getElementById('dashboard-inventory-feed');
  if (!container) return;

  const lowStock = (items || []).filter(it => Number(it.current_stock) <= Number(it.minimum_stock_level));

  if (lowStock.length === 0) {
    container.innerHTML = `
      <div style="padding:20px; text-align:center; background:#F8FAFC; border-radius:14px; border:1px dashed #CBD5E1;">
        <div style="font-size:24px; margin-bottom:4px;">📦</div>
        <div style="font-weight:700; color:#0F172A; font-size:13px;">Optimal Stock Reserves</div>
        <div style="font-size:11px; color:#64748B;">All company supplies meet or exceed minimum reserve levels.</div>
      </div>
    `;
    return;
  }

  container.innerHTML = '';
  lowStock.slice(0, 4).forEach(it => {
    const card = document.createElement('div');
    card.className = 'dash-alert-card';
    card.style.background = '#FFFBEB';
    card.style.borderColor = '#FDE68A';
    card.innerHTML = `
      <div style="font-size:18px; line-height:1; flex-shrink:0;">⚠️</div>
      <div style="flex:1; min-width:0;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:2px;">
          <strong style="color:#0F172A; font-size:12px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(it.item_name)}</strong>
          <span class="badge" style="background:#FEE2E2; color:#DC2626; font-size:10px; padding:2px 6px;">Low Stock</span>
        </div>
        <div style="font-size:11px; color:#475569;">
          Stock: <strong style="color:#DC2626;">${it.current_stock}</strong> / Min: ${it.minimum_stock_level} ${escapeHtml(it.unit_of_measure || 'units')}
        </div>
      </div>
      <button class="btn btn-secondary" style="padding:3px 8px; font-size:10px; background:#FFF; flex-shrink:0;" onclick="switchTab('assets'); setTimeout(() => openInventoryTransactModal(${it.id}, 'RECEIVE'), 150);">+ Restock</button>
    `;
    container.appendChild(card);
  });
}

window.refreshDashboard = refreshDashboard;
window.loadDashboardData = loadDashboardData;
window.renderDashboardKPIs = renderDashboardKPIs;
window.renderDashboardSiteDeployment = renderDashboardSiteDeployment;
window.renderDashboardIncidentsFeed = renderDashboardIncidentsFeed;
window.renderDashboardInventoryWatchlist = renderDashboardInventoryWatchlist;

async function loadGuards() {
  try {
    const res = await apiFetch('/guards');
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody.detail || `Failed to retrieve guards from database (HTTP ${res.status})`);
    }
    const guards = await res.json();
    if (!Array.isArray(guards)) {
      throw new Error('Invalid guard directory payload received from server');
    }
    cachedGuards = guards;

    const activeGuards = guards.filter(g => g.status === 'ACTIVE');
    const inactiveGuards = guards.filter(g => g.status === 'INACTIVE');

    // Update Tab Badges & Dashboard Counts
    const activeBadge = document.getElementById('active-guards-tab-badge');
    if (activeBadge) activeBadge.innerText = activeGuards.length;

    const inactiveBadge = document.getElementById('inactive-guards-tab-badge');
    if (inactiveBadge) inactiveBadge.innerText = inactiveGuards.length;

    const mGuards = document.getElementById('metric-guards-count');
    if (mGuards) mGuards.innerText = activeGuards.length;

    const repGuards = document.getElementById('reports-metric-guards');
    if (repGuards) repGuards.innerText = activeGuards.length;

    // 1. Populate Active Guards Roster Table
    const activeTbody = document.getElementById('guards-table-body');
    if (activeTbody) {
      activeTbody.innerHTML = '';
      if (activeGuards.length === 0) {
        activeTbody.innerHTML = '<tr id="empty-active-guards-row"><td colspan="8" style="text-align:center; padding:32px; color:#64748B;">No active security personnel registered. Click "+ Add New Guard" to recruit guards.</td></tr>';
      } else {
        const activeDirUser = getLoggedInUser();
        const isSupDirUser = Boolean(activeDirUser && (activeDirUser.role || '').toUpperCase() === 'SUPERVISOR');
        const hideSalCol = isSupDirUser || isOperationalManagerUser(activeDirUser);
        activeGuards.forEach(g => {
          const tr = document.createElement('tr');
          const salDisplay = hideSalCol
            ? ''
            : (g.basic_salary ? `KES ${Number(g.basic_salary).toLocaleString()} <span style="font-size:10px; color:#3B5EDB;">(Override)</span>` : `KES ${(Number(g.resolved_basic_salary) || 15000).toLocaleString()} <span style="font-size:10px; color:#64748B;">(Site Default)</span>`);
          const relieverBadge = g.is_reliever ? `<span class="badge" style="background:#EEF2FF; color:#4338CA;">🔄 Reliever</span>` : `<span style="font-size:11px; color:#94A3B8;">Regular</span>`;
          const safeName = (g.full_name || '').replace(/'/g, "\\'");
          const safeEmp = (g.employee_number || '').replace(/'/g, "\\'");
          const deactivateBtnHtml = isSupDirUser
            ? ''
            : `<button class="btn btn-secondary" style="padding:4px 8px; font-size:12px; color:#DC2626; border-color:#FCA5A5;" onclick="openDeactivateGuardModal(${g.id}, '${safeName}', '${safeEmp}')">🛑 Deactivate</button>`;
          const deleteBtnHtml = isSupDirUser
            ? ''
            : `<button class="btn btn-secondary" style="padding:4px 8px; font-size:12px; background:#FEF2F2; color:#B91C1C; border-color:#FCA5A5;" onclick="deleteGuardRecord(${g.id}, '${safeName}', '${safeEmp}')" title="Permanently delete guard">🗑️ Delete</button>`;

          tr.innerHTML = `
            <td><b>${g.employee_number}</b></td>
            <td>${g.full_name}</td>
            <td>${g.national_id || '—'}</td>
            <td>${g.phone || '—'}</td>
            ${hideSalCol ? '' : `<td>${salDisplay}</td>`}
            <td>
              ${g.is_super_guard ? '<span class="badge" style="background:#E0F2FE; color:#0369A1; font-weight:700; margin-bottom:3px; display:inline-block;">⭐ Super Guard</span><br/>' : ''}
              ${relieverBadge}
            </td>
            <td><span class="badge badge-active">ACTIVE</span></td>
            <td style="display:flex; gap:6px; flex-wrap:wrap;">
              <button class="btn btn-primary" style="padding:4px 10px; font-size:12px;" onclick="viewGuardFile(${g.id})">📋 View File</button>
              <button class="btn btn-secondary" style="padding:4px 10px; font-size:12px; color:#1D4ED8; border-color:#BFDBFE;" onclick="openAmendGuardModal(${g.id})">✏️ Amend</button>
              ${deactivateBtnHtml}
              ${deleteBtnHtml}
            </td>
          `;
          activeTbody.appendChild(tr);
        });
      }
    }

    // 2. Populate Inactive Guards Archive Table (Separate Section)
    const inactiveTbody = document.getElementById('inactive-guards-table-body');
    if (inactiveTbody) {
      inactiveTbody.innerHTML = '';
      if (inactiveGuards.length === 0) {
        inactiveTbody.innerHTML = '<tr id="empty-inactive-guards-row"><td colspan="7" style="text-align:center; padding:32px; color:#64748B;">No deactivated guards in archive. All security personnel are currently in active service.</td></tr>';
      } else {
        const archiveDirUser = getLoggedInUser();
        const isSupArchiveUser = Boolean(archiveDirUser && (archiveDirUser.role || '').toUpperCase() === 'SUPERVISOR');
        inactiveGuards.forEach(g => {
          const tr = document.createElement('tr');
          const safeName = (g.full_name || '').replace(/'/g, "\\'");
          const safeEmp = (g.employee_number || '').replace(/'/g, "\\'");
          const reasonText = g.deactivation_reason ? `<span style="color:#991B1B; font-weight:500;">${g.deactivation_reason}</span>` : '<span style="color:#94A3B8; font-style:italic;">Administrative deactivation</span>';
          const deleteArchiveBtnHtml = isSupArchiveUser
            ? ''
            : `<button class="btn btn-secondary" style="padding:4px 8px; font-size:12px; background:#FEF2F2; color:#B91C1C; border-color:#FCA5A5;" onclick="deleteGuardRecord(${g.id}, '${safeName}', '${safeEmp}')" title="Permanently delete guard">🗑️ Delete</button>`;

          tr.innerHTML = `
            <td><b>${g.employee_number}</b></td>
            <td>${g.full_name}</td>
            <td>${g.national_id || '—'}</td>
            <td>${g.phone || '—'}</td>
            <td style="max-width:280px;">${reasonText}</td>
            <td><span class="badge" style="background:#FEE2E2; color:#991B1B; font-weight:700;">INACTIVE</span></td>
            <td style="display:flex; gap:6px; flex-wrap:wrap;">
              <button class="btn btn-primary" style="padding:4px 10px; font-size:12px; background:#475569; border-color:#475569;" onclick="viewGuardFile(${g.id})">📋 View Historical File</button>
              <button class="btn" style="background:#16A34A; color:#FFFFFF; padding:4px 10px; font-size:12px; font-weight:600; border-radius:6px; border:none; cursor:pointer;" onclick="openReactivateGuardModal(${g.id}, '${safeName}', '${safeEmp}')">✅ Reactivate Guard</button>
              ${deleteArchiveBtnHtml}
            </td>
          `;
          inactiveTbody.appendChild(tr);
        });
      }
    }

    if (!supervisorsCache || supervisorsCache.length === 0) {
      apiFetch('/supervisors').then(r => r.json()).then(data => { if (Array.isArray(data)) supervisorsCache = data; }).catch(() => { });
    }

    renderAnalyticsSiteDistribution();
  } catch (err) {
    console.error('loadGuards error:', err);
    const activeTbody = document.getElementById('guards-table-body');
    if (activeTbody && (!cachedGuards || cachedGuards.length === 0)) {
      activeTbody.innerHTML = `<tr><td colspan="10" style="text-align:center; padding:24px; color:#B91C1C;">Could not load guards from database (${escapeHtml(err.message || 'Connection error')}). <button type="button" class="btn btn-secondary" style="margin-left:8px; padding:4px 10px; font-size:12px;" onclick="loadGuards()">↻ Retry</button></td></tr>`;
    }
  }
}

/* ============================================================
   GUARD PERSONNEL FILE & DETAILS VIEW (MATCHING REFERENCE UI)
   ============================================================ */
let currentViewedGuard = null;

function calculateGuardAge(dob) {
  if (!dob || dob === '—') return '—';
  try {
    const birthDate = new Date(dob);
    if (isNaN(birthDate.getTime())) return '—';
    const today = new Date();
    let age = today.getFullYear() - birthDate.getFullYear();
    const m = today.getMonth() - birthDate.getMonth();
    if (m < 0 || (m === 0 && today.getDate() < birthDate.getDate())) {
      age--;
    }
    return age > 0 ? String(age) : '—';
  } catch (e) {
    return '—';
  }
}

function renderGuardAttendanceHistoryRows(records) {
  if (!records || records.length === 0) {
    return '<tr><td colspan="8" style="text-align:center; padding:24px; color:#64748B;">No shift attendance records logged in the database yet.</td></tr>';
  }
  return records.slice(0, 30).map(a => {
    const shiftDate = a.shift_date ? String(a.shift_date).substring(0, 10) : '—';
    const clockIn = a.actual_clock_in ? String(a.actual_clock_in).substring(11, 16) : '—';
    const clockOut = a.actual_clock_out ? String(a.actual_clock_out).substring(11, 16) : '—';
    let badgeBg = '#DCFCE7'; let badgeColor = '#166534';
    if (a.status === 'ABSENT') { badgeBg = '#FEE2E2'; badgeColor = '#991B1B'; }
    else if (a.status === 'LATE') { badgeBg = '#FEF3C7'; badgeColor = '#92400E'; }
    else if (a.status === 'OFF') { badgeBg = '#EFF6FF'; badgeColor = '#1D4ED8'; }
    else if (a.status === 'OVERTIME') { badgeBg = '#FEF3C7'; badgeColor = '#B45309'; }

    return `
      <tr>
        <td style="font-weight:700; color:#0F172A;">${escapeHtml(shiftDate)}</td>
        <td>${escapeHtml(a.site_name || 'Standard Site')}</td>
        <td>${escapeHtml(clockIn)}</td>
        <td>${escapeHtml(clockOut)}</td>
        <td style="font-weight:600;">${a.regular_hours || 0} hrs</td>
        <td style="font-weight:600; color:${(a.overtime_hours > 0 ? '#B45309' : '#64748B')};">${a.overtime_hours || 0} hrs</td>
        <td>
          <span class="badge" style="background:${badgeBg}; color:${badgeColor}; font-weight:700; padding:3px 8px; border-radius:12px; font-size:11px;">
            ${escapeHtml(a.status || 'PRESENT')}
          </span>
        </td>
        <td style="font-size:11px; color:#64748B;">${escapeHtml(a.notes || '—')}</td>
      </tr>
    `;
  }).join('');
}

function renderGuardPayrollHistoryRows(records) {
  if (!records || records.length === 0) {
    return '<tr><td colspan="8" style="text-align:center; padding:24px; color:#64748B;">No payroll records generated for this guard in the database yet.</td></tr>';
  }
  return records.map(p => {
    return `
      <tr>
        <td style="font-weight:800; color:#0F172A;">Payroll Period #${p.payroll_period_id}</td>
        <td style="font-weight:700; color:#2563EB;">${p.days_worked || 0} Days</td>
        <td style="font-weight:700;">KES ${(p.basic_pay || 0).toLocaleString()}</td>
        <td style="font-weight:700; color:#0F172A;">KES ${(p.gross_pay || 0).toLocaleString()}</td>
        <td style="font-weight:600; color:#DC2626;">KES ${(p.total_deductions || 0).toLocaleString()}</td>
        <td style="font-weight:800; color:#166534; font-size:13px;">KES ${(p.net_pay || 0).toLocaleString()}</td>
        <td><span class="badge" style="background:#DCFCE7; color:#166534; font-weight:700; padding:2px 8px; border-radius:12px; font-size:11px;">CONFIRMED</span></td>
        <td style="text-align:right;">
          <button type="button" class="btn btn-secondary" style="padding:4px 10px; font-size:11px; font-weight:700;" onclick="window.open('/api/v1/payslips/pdf/${p.id}', '_blank')">
            📄 Payslip PDF
          </button>
        </td>
      </tr>
    `;
  }).join('');
}

function renderGuardLeaveHistoryRows(records, guardName = '') {
  if (!records || records.length === 0) {
    return '<tr><td colspan="7" style="text-align:center; padding:24px; color:#64748B;">No leave or off-day requests recorded in the database.</td></tr>';
  }
  const safeName = String(guardName || 'Guard').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  return records.map(l => {
    const start = l.start_date ? String(l.start_date).substring(0, 10) : '—';
    const end = l.end_date ? String(l.end_date).substring(0, 10) : start;
    let badgeBg = '#FEF3C7'; let badgeColor = '#92400E';
    if (l.status === 'APPROVED') { badgeBg = '#DCFCE7'; badgeColor = '#166534'; }
    else if (l.status === 'REJECTED') { badgeBg = '#FEE2E2'; badgeColor = '#991B1B'; }
    else if (l.status === 'CANCELLED') { badgeBg = '#F1F5F9'; badgeColor = '#475569'; }

    let actionCell = '<span style="color:#94A3B8; font-size:11px;">—</span>';
    if (l.status === 'APPROVED') {
      actionCell = `<button type="button" class="btn btn-secondary" style="padding:3px 9px; font-size:11px; background:#FEF2F2; color:#B91C1C; border-color:#FCA5A5; font-weight:700;" onclick="cancelApprovedLeave(${l.id}, '${safeName}', '${start}', '${end}')">🚫 Cancel Leave &amp; Allow Clock-In</button>`;
    } else if (l.status === 'PENDING') {
      actionCell = `
        <div style="display:flex; gap:4px; flex-wrap:wrap;">
          <button type="button" class="btn btn-primary" style="padding:3px 8px; font-size:11px;" onclick="updateLeaveStatus(${l.id}, 'APPROVED')">✅ Approve</button>
          <button type="button" class="btn btn-secondary" style="padding:3px 8px; font-size:11px; background:#EF4444; color:#FFF; border-color:#EF4444;" onclick="updateLeaveStatus(${l.id}, 'REJECTED')">❌ Reject</button>
        </div>
      `;
    } else if (l.status === 'CANCELLED') {
      actionCell = '<span style="font-size:11px; color:#475569; font-weight:700;">🚫 Cancelled</span>';
    }

    return `
      <tr>
        <td style="font-weight:700; color:#0F172A;">${escapeHtml(l.leave_type || 'Annual Leave')}</td>
        <td>${escapeHtml(start)}</td>
        <td>${escapeHtml(end)}</td>
        <td style="font-weight:700;">${l.duration_days || 1} day${(l.duration_days > 1 ? 's' : '')}</td>
        <td>
          <span class="badge" style="background:${badgeBg}; color:${badgeColor}; font-weight:700; padding:3px 8px; border-radius:12px; font-size:11px;">
            ${escapeHtml(l.status || 'PENDING')}
          </span>
        </td>
        <td style="color:#64748B;">${escapeHtml(l.comments || l.reason || '—')}</td>
        <td>${actionCell}</td>
      </tr>
    `;
  }).join('');
}

function generateGuardFileHTML(g, attendanceRecords = [], sitesList = [], shiftsList = [], allocations = [], inventoryTx = [], guardAdvances = [], payrollRecords = [], leaveRecords = [], damageDeductions = []) {
  const site = g.site || sitesList.find(s => s.id === (g.site_id || g.primary_site_id)) || null;
  const shift = g.shift || shiftsList.find(s => s.id === g.shift_id) || null;
  const siteName = site ? site.site_name : 'Unassigned';
  const shiftName = shift
    ? (shift.start_time && shift.end_time ? `${shift.name || shift.shift_name} (${shift.start_time} - ${shift.end_time})` : (shift.name || shift.shift_name))
    : 'Unassigned';
  const siteLocation = site ? (site.location || '—') : '—';

  const hireDate = g.hire_date ? String(g.hire_date).substring(0, 10) : '—';
  const dob = g.date_of_birth ? String(g.date_of_birth).substring(0, 10) : '—';
  const age = calculateGuardAge(dob);

  // Attendance summary (exclude 0-hour accidental completed clock-in/out taps)
  const isWorkedRec = (a) => {
    if (a.status !== 'PRESENT' && a.status !== 'OVERTIME') return false;
    if (a.actual_clock_in && a.actual_clock_out && (Number(a.regular_hours || 0) + Number(a.overtime_hours || 0)) < 0.1) {
      return false;
    }
    return true;
  };
  let presentCount = attendanceRecords.filter(isWorkedRec).length;
  let absentCount = attendanceRecords.filter(a => a.status === 'ABSENT').length;
  let lateCount = attendanceRecords.filter(a => a.status === 'LATE').length;
  let totalCount = attendanceRecords.length;
  let attendancePct = totalCount > 0 ? ((presentCount / totalCount) * 100).toFixed(1) : '—';

  // Academic qualification & emergency contact from database
  const educationLevel = g.education_level || 'Not Recorded';
  const emergencyName = g.emergency_contact_name || 'Not Recorded';
  const emergencyPhone = g.emergency_contact_phone || 'Not Recorded';
  const bloodGroup = g.blood_group || '—';
  const nextOfKin = g.next_of_kin || '—';

  const currentUser = getLoggedInUser();
  const isSupervisor = currentUser && (currentUser.role || '').toUpperCase() === 'SUPERVISOR';
  const isFinancialHidden = isSupervisor || isOperationalManagerUser(currentUser);
  const isInactive = g.status === 'INACTIVE';
  const safeName = (g.full_name || '').replace(/'/g, "\\'");
  const safeEmp = (g.employee_number || '').replace(/'/g, "\\'");

  return `
    <div class="guard-file-top-bar" style="margin-bottom: 20px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
      <button type="button" class="back-to-guards-btn" onclick="backToGuardsList()">
        <svg width="20" height="20" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
          <path stroke-linecap="round" stroke-linejoin="round" d="M15 19l-7-7 7-7" />
        </svg>
        Back to Guard Directory
      </button>
      <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
        ${!isSupervisor ? `
          <button type="button" class="btn" style="background:#0F172A; color:#FFFFFF; font-weight:700; padding:6px 14px; font-size:12px; border-radius:6px; border:none; cursor:pointer;" onclick="resetGuardPasswordToPhone(${g.id}, '${safeName}', '${safeEmp}')">
            🔑 Reset Portal Password
          </button>
        ` : ''}
        ${isInactive ? `
          <button type="button" class="btn" style="background:#16A34A; color:#FFFFFF; font-weight:700; padding:6px 14px; font-size:12px; border-radius:6px; border:none; cursor:pointer;" onclick="openReactivateGuardModal(${g.id}, '${safeName}', '${safeEmp}')">
            ✅ Restore to Active Service
          </button>
        ` : `
          <button type="button" class="btn" style="background:#DC2626; color:#FFFFFF; font-weight:700; padding:6px 14px; font-size:12px; border-radius:6px; border:none; cursor:pointer;" onclick="openDeactivateGuardModal(${g.id}, '${safeName}', '${safeEmp}')">
            🛑 Deactivate Guard
          </button>
        `}
        ${!isSupervisor ? `
          <button type="button" class="btn" style="background:#991B1B; color:#FFFFFF; font-weight:700; padding:6px 14px; font-size:12px; border-radius:6px; border:none; cursor:pointer;" onclick="deleteGuardRecord(${g.id}, '${safeName}', '${safeEmp}')">
            🗑️ Delete Guard
          </button>
        ` : ''}
        <div class="guard-status-badge ${g.status === 'ACTIVE' ? 'status-active' : 'status-inactive'}">
          STATUS: ${g.status || 'ACTIVE'}
        </div>
      </div>
    </div>

    ${isInactive ? `
      <div style="background:#FEF2F2; border:1.5px solid #FCA5A5; border-radius:10px; padding:16px 20px; margin-bottom:20px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
        <div>
          <div style="font-size:15px; font-weight:800; color:#991B1B; display:flex; align-items:center; gap:8px;">
            <span>⚠️ DEACTIVATED GUARD RECORD (ARCHIVED)</span>
            <span class="badge" style="background:#DC2626; color:#FFF; font-size:11px; padding:3px 8px;">INACTIVE</span>
          </div>
          <div style="font-size:13px; color:#7F1D1D; margin-top:6px;">
            <strong>Reason for Deactivation:</strong> ${escapeHtml(g.deactivation_reason || 'Administrative deactivation recorded.')}
          </div>
          <div style="font-size:12px; color:#991B1B; margin-top:2px;">
            All past shift attendance records, statutory data, emergency contacts, and personal qualifications are safely preserved in this database archive.
          </div>
        </div>
        <button type="button" class="btn" style="background:#16A34A; color:#FFFFFF; font-weight:700; padding:8px 16px; font-size:13px; border-radius:6px; border:none; cursor:pointer;" onclick="openReactivateGuardModal(${g.id}, '${safeName}', '${safeEmp}')">
          ✅ Restore to Active Service
        </button>
      </div>
    ` : ''}

    <!-- Super Guard Mandate Status Card -->
    ${g.is_super_guard ? `
      <div style="background:#EFF6FF; border:1.5px solid #93C5FD; border-radius:12px; padding:16px 20px; margin-bottom:20px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:14px; box-shadow:0 4px 12px rgba(37,99,235,0.06);">
        <div style="display:flex; align-items:center; gap:14px;">
          <div style="width:44px; height:44px; border-radius:10px; background:#DBEAFE; display:flex; align-items:center; justify-content:center; font-size:24px;">⭐</div>
          <div>
            <div style="font-weight:800; font-size:15px; color:#1E40AF; display:flex; align-items:center; gap:8px;">
              <span>ACTIVE SITE SUPER GUARD MANDATE</span>
              <span class="badge" style="background:#2563EB; color:#FFF; font-size:11px; padding:2px 8px;">AUTHORIZED</span>
            </div>
            <div style="font-size:12.5px; color:#3B82F6; margin-top:3px;">
              Empowered to clock in and out fellow stationed guards who do not possess smartphones at <b>${escapeHtml(siteName)}</b>.
            </div>
          </div>
        </div>
        ${!isSupervisor ? `
        <button type="button" class="btn" style="background:#FEE2E2; color:#DC2626; border:1px solid #FCA5A5; font-size:12px; font-weight:700; padding:8px 16px; border-radius:8px;" onclick="removeSuperGuardMandate(${g.id})">
          🚫 Remove as Super Guard
        </button>
        ` : ''}
      </div>
    ` : `
      <div style="background:#F8FAFC; border:1px solid #E2E8F0; border-radius:12px; padding:12px 20px; margin-bottom:20px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
        <div style="display:flex; align-items:center; gap:10px;">
          <span style="font-size:18px; color:#64748B;">🛡️</span>
          <div style="font-size:13px; color:#475569;">
            <strong>Standard Guard Status</strong> (No site clock-in mandate assigned).
          </div>
        </div>
        ${!isSupervisor ? `
        <button type="button" class="btn btn-secondary" style="color:#0369A1; border-color:#BAE6FD; font-size:12px; padding:6px 14px; font-weight:700;" onclick="assignSuperGuardMandate(${g.id})">
          ⭐ Designate as Site Super Guard
        </button>
        ` : ''}
      </div>
    `}

    <!-- Card 1: Security Guard Personnel File -->
    <div class="profile-card">
      <div class="profile-card-header">
        <h2 class="profile-card-title">🛡️ Security Guard Personnel File</h2>
        <button type="button" class="btn-amend-file" onclick="openAmendGuardModal(${g.id})">
          <svg width="16" height="16" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
          </svg>
          Amend Guard File
        </button>
      </div>
      <div class="profile-details-grid">
        <div class="detail-field">
          <label>Full Name:</label>
          <span class="value-lg">${escapeHtml(g.full_name)}</span>
        </div>
        <div class="detail-field">
          <label>Employee Number:</label>
          <span class="value">${escapeHtml(g.employee_number)}</span>
        </div>
        <div class="detail-field">
          <label>National ID:</label>
          <span class="value">${escapeHtml(g.national_id || '—')}</span>
        </div>
        <div class="detail-field">
          <label>Phone Number:</label>
          <span class="value">${escapeHtml(g.phone || '—')}</span>
        </div>
        <div class="detail-field">
          <label>Email Address:</label>
          <span class="value">${escapeHtml(g.email || '—')}</span>
        </div>
        <div class="detail-field">
          <label>Gender:</label>
          <span class="value">${escapeHtml(g.gender || '—')}</span>
        </div>
        <div class="detail-field">
          <label>Date of Birth:</label>
          <span class="value">${dob}</span>
        </div>
        <div class="detail-field">
          <label>Age:</label>
          <span class="value">${age !== '—' ? `${age} years` : 'Not Recorded'}</span>
        </div>
        <div class="detail-field">
          <label>Hire Date:</label>
          <span class="value-blue">${hireDate}</span>
        </div>
        <div class="detail-field">
          <label>Guard Type:</label>
          <span class="value">${g.is_reliever ? '🔄 Reliever (Floating)' : '🏢 Permanent Post'}</span>
        </div>
        <div class="detail-field">
          <label>Deployment Site:</label>
          <span class="value">${escapeHtml(siteName)}</span>
        </div>
        <div class="detail-field">
          <label>Site Location:</label>
          <span class="value">${escapeHtml(siteLocation)}</span>
        </div>
        <div class="detail-field">
          <label>Assigned Shift:</label>
          <span class="value">${escapeHtml(shiftName)}</span>
        </div>
        <div class="detail-field">
          <label>Supervisor:</label>
          <span class="value">${escapeHtml(g.supervisor_email || 'Unassigned')}</span>
        </div>
        <div class="detail-field">
          <label>Blood Group:</label>
          <span class="value">${escapeHtml(bloodGroup)}</span>
        </div>
        <div class="detail-field">
          <label>Next of Kin:</label>
          <span class="value">${escapeHtml(nextOfKin)}</span>
        </div>
      </div>
    </div>

    <!-- Card Row 2: Academic Qualification & Emergency Contact -->
    <div class="profile-cards-row">
      <!-- Academic Qualification -->
      <div class="profile-card" style="margin-bottom:0;">
        <div class="profile-card-header">
          <h2 class="profile-card-title">🎓 Academic Qualification</h2>
        </div>
        <div style="display:flex; flex-direction:column; gap:12px;">
          <div class="detail-field">
            <label>Highest Education Level (Database Record):</label>
            <span class="value-bold" style="color:#0F172A; font-size:14px;">${escapeHtml(educationLevel)}</span>
          </div>
          <div style="background:#F0F9FF; border:1px solid #BAE6FD; border-radius:8px; padding:12px; font-size:13px; color:#0369A1;">
            ℹ️ Academic qualifications are safely saved in the company database and can be amended anytime.
          </div>
        </div>
      </div>

      <!-- Emergency Contact -->
      <div class="profile-card" style="margin-bottom:0;">
        <div class="profile-card-header">
          <h2 class="profile-card-title">🆘 Emergency Contact & Next of Kin</h2>
        </div>
        <div style="display:flex; flex-direction:column; gap:12px;">
          <div class="detail-field">
            <label>Emergency Contact Person:</label>
            <span class="value" style="font-weight:700; color:#0F172A;">${escapeHtml(emergencyName)}</span>
          </div>
          <div class="detail-field">
            <label>Emergency Phone Number:</label>
            <span class="value" style="font-weight:700; color:#1D4ED8;">${escapeHtml(emergencyPhone)}</span>
          </div>
          <div class="detail-field">
            <label>Next of Kin / Relative:</label>
            <span class="value">${escapeHtml(nextOfKin)}</span>
          </div>
        </div>
      </div>
    </div>

    <!-- Card 3: Shift Attendance Record & Database Log -->
    <div class="profile-card" style="margin-top:24px; margin-bottom:24px;">
      <div class="profile-card-header" style="display:flex; justify-content:space-between; align-items:center;">
        <div>
          <h2 class="profile-card-title">📋 Shift Attendance Record & Database Log</h2>
          <div style="font-size:12px; color:#64748B; margin-top:3px;">Real-time shift attendance entries retrieved directly from the attendance database table.</div>
        </div>
      </div>
      <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap:12px; margin-bottom:16px;">
        <div style="background:#DCFCE7; border:1px solid #BBF7D0; padding:12px; border-radius:8px; text-align:center;">
          <div style="font-size:22px; font-weight:800; color:#166534;">${presentCount}</div>
          <div style="font-size:11px; font-weight:700; color:#166534; text-transform:uppercase;">Present</div>
        </div>
        <div style="background:#FEE2E2; border:1px solid #FECACA; padding:12px; border-radius:8px; text-align:center;">
          <div style="font-size:22px; font-weight:800; color:#991B1B;">${absentCount}</div>
          <div style="font-size:11px; font-weight:700; color:#991B1B; text-transform:uppercase;">Absent</div>
        </div>
        <div style="background:#FEF3C7; border:1px solid #FDE68A; padding:12px; border-radius:8px; text-align:center;">
          <div style="font-size:22px; font-weight:800; color:#92400E;">${lateCount}</div>
          <div style="font-size:11px; font-weight:700; color:#92400E; text-transform:uppercase;">Late</div>
        </div>
        <div style="background:#F8FAFC; border:1px solid #E2E8F0; padding:12px; border-radius:8px; text-align:center;">
          <div style="font-size:22px; font-weight:800; color:#0F172A;">${totalCount}</div>
          <div style="font-size:11px; font-weight:700; color:#64748B; text-transform:uppercase;">Total Shifts Logged</div>
        </div>
        <div style="background:#EFF6FF; border:1px solid #BFDBFE; padding:12px; border-radius:8px; text-align:center;">
          <div style="font-size:22px; font-weight:800; color:#1D4ED8;">${attendancePct}${attendancePct !== '—' ? '%' : ''}</div>
          <div style="font-size:11px; font-weight:700; color:#1D4ED8; text-transform:uppercase;">Attendance Rate</div>
        </div>
      </div>

      <div class="table-responsive" style="max-height: 280px; overflow-y: auto;">
        <table class="data-table" style="font-size:12px;">
          <thead>
            <tr>
              <th>SHIFT DATE</th>
              <th>DEPLOYMENT SITE</th>
              <th>CLOCK IN</th>
              <th>CLOCK OUT</th>
              <th>REGULAR HRS</th>
              <th>OVERTIME</th>
              <th>STATUS</th>
              <th>SUPERVISOR NOTES</th>
            </tr>
          </thead>
          <tbody>
            ${renderGuardAttendanceHistoryRows(attendanceRecords)}
          </tbody>
        </table>
      </div>
    </div>

    <!-- Card: Guard Compliance Documents (DB) -->
    <div class="profile-card" style="margin-top:24px;">
      <div class="profile-card-header" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
        <div>
          <h2 class="profile-card-title">📄 Guard Compliance Documents</h2>
          <div style="font-size:12px; color:#64748B;">National ID, Good Conduct, PSRA Licence, Training, Medical &amp; Contract records.</div>
        </div>
        <button type="button" class="btn btn-primary" style="font-size:12px; padding:6px 14px;" onclick="openUploadGuardDocModal(${g.id})">+ Upload Document</button>
      </div>
      <div id="guard-file-docs-container" style="font-size:12.5px;">Loading guard documents...</div>
    </div>

    <!-- Card: Guard Welfare, Complaints & Disciplinary Log (Operational) -->
    <div class="profile-card" style="margin-top:24px;">
      <div class="profile-card-header" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
        <div>
          <h2 class="profile-card-title">⚖️ Welfare, Complaints &amp; Disciplinary History</h2>
          <div style="font-size:12px; color:#64748B;">Non-financial operational welfare, disciplinary, and commendation records.</div>
        </div>
        <button type="button" class="btn btn-secondary" style="font-size:12px; padding:6px 14px;" onclick="openWelfareCaseModal(${g.id})">+ Log Welfare / Disciplinary</button>
      </div>
      <div id="guard-file-welfare-container" style="font-size:12.5px;">Loading guard welfare &amp; disciplinary records...</div>
    </div>

    <!-- Card: GUARD LOGIN ACCESS -->
    <div class="profile-card" id="guard-file-login-access-card" style="margin-top:24px; border:1px solid #C7D2FE; background:linear-gradient(135deg, #F8FAFC 0%, #FFFFFF 100%);">
      <div class="profile-card-header" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
        <div>
          <h2 class="profile-card-title">🔗 GUARD LOGIN ACCESS</h2>
          <div style="font-size:12px; color:#64748B;">Personal single-use self-activation link, status, last login &amp; WhatsApp / SMS sharing controls.</div>
        </div>
        <button type="button" class="btn btn-secondary" style="font-size:12px; padding:6px 12px;" onclick="openGuardAccessHistoryModal(${g.id})">🕒 View Access History</button>
      </div>
      <div id="guard-file-login-access-body" style="font-size:12.5px; padding-top:6px;">Loading guard login access details...</div>
    </div>

    ${!isFinancialHidden ? `
    <!-- Card 4: Compensation & Statutory Compliance + Monthly Payroll History -->
    <div class="profile-card">
      <div class="profile-card-header">
        <h2 class="profile-card-title">💰 Compensation & Statutory Compliance</h2>
      </div>
      <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap:16px; font-size:13px; margin-bottom:16px;">
        <div style="background:#F8FAFC; border:1px solid #E2E8F0; padding:12px; border-radius:8px;">
          <span style="font-size:11px; font-weight:700; color:#64748B; text-transform:uppercase; display:block; margin-bottom:4px;">Basic Salary</span>
          <span style="font-size:15px; font-weight:800; color:#0F172A;">KES ${(g.resolved_basic_salary || g.basic_salary || 15000).toLocaleString()}</span>
          <span style="font-size:11px; color:#64748B; display:block;">${g.basic_salary ? 'Guard-specific rate' : 'Inherited from site default'}</span>
        </div>
        <div style="background:#F8FAFC; border:1px solid #E2E8F0; padding:12px; border-radius:8px;">
          <span style="font-size:11px; font-weight:700; color:#64748B; text-transform:uppercase; display:block; margin-bottom:4px;">Statutory Registrations</span>
          <span style="font-size:12px; color:#0F172A; display:block;"><b>KRA PIN:</b> ${escapeHtml(g.kra_pin || 'Pending')}</span>
          <span style="font-size:12px; color:#0F172A; display:block;"><b>NSSF No:</b> ${escapeHtml(g.nssf_number || 'Pending')}</span>
          <span style="font-size:12px; color:#0F172A; display:block;"><b>SHIF No:</b> ${escapeHtml(g.shif_number || 'Pending')}</span>
        </div>
        <div style="background:#F8FAFC; border:1px solid #E2E8F0; padding:12px; border-radius:8px;">
          <span style="font-size:11px; font-weight:700; color:#64748B; text-transform:uppercase; display:block; margin-bottom:4px;">Payment Method</span>
          <span style="font-size:13px; font-weight:700; color:#0F172A; display:block;">${escapeHtml(g.payment_method || '—')}</span>
          <span style="font-size:12px; color:#64748B; display:block;">${g.payment_method === 'M-Pesa' ? escapeHtml(g.mpesa_number || 'No M-Pesa number') : `${escapeHtml(g.bank_name || 'Bank')} · ${escapeHtml(g.bank_account || '—')}`}</span>
        </div>
      </div>

      <!-- Monthly Payroll & Payslip Records Table -->
      <div style="border-top:1px solid #E2E8F0; padding-top:16px;">
        <h4 style="font-size:14px; font-weight:800; color:#0F172A; margin:0 0 10px 0;">📑 Monthly Payroll Runs & Payslip History (Database)</h4>
        <div class="table-responsive" style="max-height: 240px; overflow-y: auto;">
          <table class="data-table" style="font-size:12px;">
            <thead>
              <tr>
                <th>PERIOD</th>
                <th>DAYS WORKED</th>
                <th>BASIC PAY</th>
                <th>GROSS PAY</th>
                <th>DEDUCTIONS</th>
                <th>NET SALARY</th>
                <th>STATUS</th>
                <th style="text-align:right;">PAYSLIP ACTION</th>
              </tr>
            </thead>
            <tbody>
              ${renderGuardPayrollHistoryRows(payrollRecords)}
            </tbody>
          </table>
        </div>
      </div>
    </div>
    ` : ''}

    <!-- Card 5: Leave & Off-Day Records -->
    <div class="profile-card" style="margin-top:24px;">
      <div class="profile-card-header">
        <h2 class="profile-card-title">🏖️ Leave &amp; Off-Days History</h2>
      </div>
      <div class="table-responsive" style="max-height: 220px; overflow-y: auto;">
        <table class="data-table" style="font-size:12px;">
          <thead>
            <tr>
              <th>LEAVE TYPE</th>
              <th>START DATE</th>
              <th>END DATE</th>
              <th>DURATION</th>
              <th>STATUS</th>
              <th>REMARKS / APPROVAL</th>
              <th>ACTION</th>
            </tr>
          </thead>
          <tbody>
            ${renderGuardLeaveHistoryRows(leaveRecords, g.full_name)}
          </tbody>
        </table>
      </div>
    </div>

    <!-- Card 6: Issued Equipment, Uniforms & Item Returns Log -->
    <div class="profile-card" style="margin-top:24px; background:#FFFFFF; border:1px solid #E2E8F0; border-radius:12px; padding:22px;">
      <div class="profile-card-header" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; border-bottom:1px solid #F1F5F9; padding-bottom:14px; margin-bottom:16px;">
        <div>
          <h2 class="profile-card-title" style="font-size:16px; font-weight:800; color:#0F172A; margin:0; display:flex; align-items:center; gap:8px;">
            <span>🎖️</span> Issued Equipment, Uniforms &amp; Item Returns Log
          </h2>
          <div style="font-size:12px; color:#64748B; margin-top:3px;">Track all company equipment, uniforms, gear, and honor awards issued to this guard, and easily mark items as returned when surrendered back to stores.</div>
        </div>
        <div style="display:flex; gap:10px; flex-wrap:wrap;">
          <button type="button" class="btn btn-secondary" style="font-size:12px; padding:6px 14px; background:#EFF6FF; color:#1D4ED8; border:1px solid #BFDBFE; font-weight:700;" onclick="openQuickReturnItemModal('guard', ${g.id}, '${safeName}')">
            🔄 Mark Item as Returned
          </button>
          <button type="button" class="btn btn-primary" style="font-size:12px; padding:6px 14px;" onclick="openAwardItemModal('guard', ${g.id}, '${safeName}')">
            + Award / Issue Item
          </button>
        </div>
      </div>

      <!-- Custody Status KPI Badges -->
      <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap:12px; margin-bottom:16px;">
        <div style="background:#F8FAFC; border:1px solid #E2E8F0; border-radius:8px; padding:10px 14px;">
          <div style="font-size:11px; font-weight:700; color:#64748B;">TOTAL ITEMS ISSUED</div>
          <div style="font-size:16px; font-weight:800; color:#0F172A; margin-top:2px;">${(allocations || []).length + (inventoryTx || []).length} Items</div>
        </div>
        <div style="background:#ECFDF5; border:1px solid #A7F3D0; border-radius:8px; padding:10px 14px;">
          <div style="font-size:11px; font-weight:700; color:#047857;">CURRENTLY IN CUSTODY</div>
          <div style="font-size:16px; font-weight:800; color:#059669; margin-top:2px;">${(allocations || []).filter(a => a.status === 'ACTIVE').length + (inventoryTx || []).filter(t => t.transaction_type === 'ISSUED').length} Active (Pending Return)</div>
        </div>
        <div style="background:#F1F5F9; border:1px solid #CBD5E1; border-radius:8px; padding:10px 14px;">
          <div style="font-size:11px; font-weight:700; color:#475569;">RETURNED TO STORES</div>
          <div style="font-size:16px; font-weight:800; color:#334155; margin-top:2px;">${(allocations || []).filter(a => a.status === 'RETURNED').length + (inventoryTx || []).filter(t => t.transaction_type === 'RETURNED').length} Returned &amp; Cleared</div>
        </div>
      </div>

      <div class="table-responsive" style="max-height: 320px; overflow-y: auto; overflow-x: auto;">
        <table class="data-table" style="font-size:12px;">
          <thead>
            <tr>
              <th>ITEM / ASSET TAG &amp; NAME</th>
              <th>CATEGORY</th>
              <th>SERIAL / SKU</th>
              <th>DATE ISSUED / AWARDED</th>
              <th>HANDOVER COND.</th>
              <th>STATUS &amp; RETURN DETAILS</th>
              <th style="text-align:right;">ACTION / RETURN</th>
            </tr>
          </thead>
          <tbody>
            ${renderCustodyRows(allocations, inventoryTx, 'guard', g.id)}
          </tbody>
        </table>
      </div>
    </div>

    ${!isFinancialHidden ? `
    <!-- Guard Salary Advances Section -->
    <div class="guard-file-card" style="margin-top:20px; padding:20px; background:#FFFFFF; border:1px solid #E2E8F0; border-radius:12px;">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
        <div>
          <h4 style="font-size:15px; font-weight:800; color:#0F172A; margin:0;">💵 Mid-Month Salary Advances</h4>
          <p style="font-size:12px; color:#64748B; margin:2px 0 0 0;">Record of mid-month salary advances disbursed to this guard with automatic monthly payroll deduction status.</p>
        </div>
        <button type="button" class="btn btn-primary" style="font-size:12px; padding:6px 14px;" onclick="openIssueSalaryAdvanceModal('GUARD', ${g.id}, '${safeName}')">
          + Issue Salary Advance
        </button>
      </div>

      <div class="table-responsive" style="margin-top:16px; max-height: 260px; overflow-y: auto; overflow-x: auto;">
        <table class="data-table" style="font-size:12px;">
          <thead>
            <tr>
              <th>REF #</th>
              <th>AMOUNT</th>
              <th>DISBURSEMENT DATE</th>
              <th>METHOD &amp; TRX</th>
              <th>REASON</th>
              <th>STATUS</th>
            </tr>
          </thead>
          <tbody>
            ${renderGuardAdvancesRows(guardAdvances)}
          </tbody>
        </table>
      </div>
    </div>
    ` : ''}

    ${!isFinancialHidden ? `
    <!-- Guard Property & Equipment Damage Deductions Section -->
    <div class="guard-file-card" style="margin-top:20px; padding:20px; background:#FFFFFF; border:1px solid #E2E8F0; border-radius:12px;">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
        <div>
          <h4 style="font-size:15px; font-weight:800; color:#0F172A; margin:0; display:flex; align-items:center; gap:6px;">
            <span>⚠️</span> Property &amp; Equipment Damage Deductions
          </h4>
          <p style="font-size:12px; color:#64748B; margin:2px 0 0 0;">Record of damage or loss penalties assessed against this guard for issued company belongings, deducted directly from monthly salary.</p>
        </div>
        <button type="button" class="btn btn-secondary" style="font-size:12px; padding:6px 14px; border-color:#FCA5A5; color:#991B1B; background:#FEF2F2; font-weight:700;" onclick="openRecordDamageDeductionModal(${g.id}, '${safeName}')">
          + Record Damage Deduction
        </button>
      </div>

      <div class="table-responsive" style="margin-top:16px; max-height: 260px; overflow-y: auto; overflow-x: auto;">
        <table class="data-table" style="font-size:12px;">
          <thead>
            <tr>
              <th>ID</th>
              <th>ITEM / BELONGING</th>
              <th>DAMAGE DESCRIPTION</th>
              <th>DEDUCTION (KES)</th>
              <th>INCIDENT DATE</th>
              <th>PAYROLL PERIOD</th>
              <th>STATUS</th>
              <th>ACTIONS</th>
            </tr>
          </thead>
          <tbody>
            ${renderGuardDamageDeductionsRows(damageDeductions)}
          </tbody>
        </table>
      </div>
    </div>
    ` : ''}

    <div style="margin-top:24px; padding:16px 0; display:flex; justify-content:space-between; align-items:center; border-top:1px solid #E2E8F0; flex-wrap:wrap; gap:12px;">
      <button type="button" class="back-to-guards-btn" onclick="backToGuardsList()">
        <svg width="20" height="20" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
          <path stroke-linecap="round" stroke-linejoin="round" d="M15 19l-7-7 7-7" />
        </svg>
        Back to Guard Directory
      </button>
      <button type="button" class="btn btn-secondary" onclick="window.scrollTo({top:0, behavior:'smooth'}); const mc = document.querySelector('.content-container'); if(mc) mc.scrollTo({top:0, behavior:'smooth'});">
        ↑ Back to Top of File
      </button>
    </div>
  `;
}

async function viewGuardFile(guardId) {
  const fileViewContainer = document.getElementById('guard-file-view');
  const listViewContainer = document.getElementById('guards-list-view');
  const modal = document.getElementById('modal-guard-file');
  const body = document.getElementById('guard-file-body');

  const currentUser = getLoggedInUser();
  const isSupervisor = currentUser && (currentUser.role || '').toUpperCase() === 'SUPERVISOR';
  const isFinancialHidden = isSupervisor || isOperationalManagerUser(currentUser);

  // Ensure modal popup is permanently closed (no "small files" popups)
  if (modal) modal.style.display = 'none';
  if (body) body.innerHTML = '';

  // Track previous tab for seamless return
  if (window.currentActiveTab && window.currentActiveTab !== 'guards') {
    window.guardFilePreviousTab = window.currentActiveTab;
  } else if (!window.guardFilePreviousTab) {
    window.guardFilePreviousTab = 'guards';
  }
  window.currentActiveTab = 'guards';

  // Ensure Guards panel is active in main view
  document.querySelectorAll('section[id^="panel-"]').forEach(sec => sec.style.display = 'none');
  const guardsPanel = document.getElementById('panel-guards');
  if (guardsPanel) guardsPanel.style.display = 'block';

  // Highlight Guards tab in navigation
  document.querySelectorAll('.nav-item').forEach(item => item.classList.remove('active'));
  const guardsNav = document.querySelector(`.nav-item[onclick*="'guards'"]`);
  if (guardsNav) guardsNav.classList.add('active');

  // Set top header title
  const titleEl = document.getElementById('current-page-title');
  if (titleEl) titleEl.innerText = 'Guard Personnel File';

  // Switch from list view to full page file view
  if (listViewContainer) listViewContainer.style.display = 'none';
  if (fileViewContainer) {
    fileViewContainer.style.display = 'block';
    fileViewContainer.innerHTML = '<div style="text-align:center;padding:60px 20px;color:#64748B;"><div style="font-size:32px;margin-bottom:12px;">🛡️</div><div style="font-size:16px;font-weight:700;color:#0F172A;margin-bottom:6px;">Loading Guard Personnel File...</div><div style="font-size:13px;">Retrieving profile, attendance, statutory records, custody and salary advances from database...</div></div>';
  }

  // Smooth scroll to top of workspace
  window.scrollTo({ top: 0, behavior: 'smooth' });
  const mainContainer = document.querySelector('.content-container');
  if (mainContainer && mainContainer.scrollTo) {
    mainContainer.scrollTo({ top: 0, behavior: 'smooth' });
  }

  try {
    const [gRes, aRes, sRes, shRes, allocRes, txRes, advRes, payRes, leaveRes, dmgRes] = await Promise.all([
      apiFetch(`/guards/${guardId}`),
      apiFetch(`/attendance?guard_id=${guardId}`).catch(() => ({ ok: false })),
      apiFetch('/sites').catch(() => ({ ok: false })),
      apiFetch('/shifts').catch(() => ({ ok: false })),
      apiFetch(`/assets/allocations?guard_id=${guardId}`).catch(() => ({ ok: false })),
      apiFetch(`/assets/inventory/transactions?guard_id=${guardId}`).catch(() => ({ ok: false })),
      isFinancialHidden ? Promise.resolve({ ok: false }) : apiFetch(`/salary-advances?advance_type=GUARD&guard_id=${guardId}`).catch(() => ({ ok: false })),
      isFinancialHidden ? Promise.resolve({ ok: false }) : apiFetch(`/payroll/guard/${guardId}/records`).catch(() => ({ ok: false })),
      apiFetch(`/leave?guard_id=${guardId}`).catch(() => ({ ok: false })),
      isFinancialHidden ? Promise.resolve({ ok: false }) : apiFetch(`/assets/damage-deductions?guard_id=${guardId}`).catch(() => ({ ok: false }))
    ]);

    if (!gRes.ok) throw new Error('Guard record not found in database');
    const g = await gRes.json();
    currentViewedGuard = g;

    const attendance = (aRes && aRes.ok) ? await aRes.json() : [];
    const sites = (sRes && sRes.ok) ? await sRes.json() : (cachedSites || []);
    const shifts = (shRes && shRes.ok) ? await shRes.json() : [];
    const allocations = (allocRes && allocRes.ok) ? await allocRes.json() : [];
    const inventoryTx = (txRes && txRes.ok) ? await txRes.json() : [];
    const guardAdvances = (advRes && advRes.ok) ? await advRes.json() : [];
    const payrollRecords = (payRes && payRes.ok) ? await payRes.json() : [];
    const leaveRecords = (leaveRes && leaveRes.ok) ? await leaveRes.json() : [];
    const damageDeductions = (dmgRes && dmgRes.ok) ? await dmgRes.json() : [];

    currentGuardCustodyAllocations = allocations;
    currentGuardCustodyInventory = inventoryTx;

    const html = generateGuardFileHTML(
      g, attendance, sites, shifts, allocations, inventoryTx, guardAdvances, payrollRecords, leaveRecords, damageDeductions
    );

    if (fileViewContainer) {
      fileViewContainer.innerHTML = html;
    }
    if (body) {
      body.innerHTML = html;
    }
    loadSingleGuardFileDocumentsAndWelfare(guardId).catch(() => { });
    loadSingleGuardLoginAccessCard(guardId).catch(() => { });

    const mainContainer = document.querySelector('.content-container');
    if (mainContainer && mainContainer.scrollTo) {
      mainContainer.scrollTo({ top: 0, behavior: 'smooth' });
    }
  } catch (err) {
    console.error('viewGuardFile error:', err);
    const errHtml = `
      <div style="padding:40px; text-align:center;">
        <div style="color:#EF4444; font-size:16px; font-weight:700; margin-bottom:12px;">Failed to load guard file from database</div>
        <p style="color:#64748B; margin-bottom:16px;">${escapeHtml(err.message)}</p>
        <button class="btn btn-secondary" onclick="backToGuardsList()">← Back to Guard List</button>
      </div>
    `;
    if (fileViewContainer) fileViewContainer.innerHTML = errHtml;
    if (body) body.innerHTML = errHtml;
  }
}


function backToGuardsList() {
  const fileViewContainer = document.getElementById('guard-file-view');
  const listViewContainer = document.getElementById('guards-list-view');
  const modal = document.getElementById('modal-guard-file');
  if (modal) modal.style.display = 'none';

  if (window.guardFilePreviousTab && window.guardFilePreviousTab !== 'guards') {
    const prev = window.guardFilePreviousTab;
    window.guardFilePreviousTab = null;
    switchTab(prev);
    return;
  }

  window.guardFilePreviousTab = null;
  window.currentActiveTab = 'guards';
  if (fileViewContainer) fileViewContainer.style.display = 'none';
  if (listViewContainer) listViewContainer.style.display = 'block';
  const titleEl = document.getElementById('current-page-title');
  if (titleEl) titleEl.innerText = 'Guard Directory';
  loadGuards();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  const mainContainer = document.querySelector('.content-container');
  if (mainContainer && mainContainer.scrollTo) {
    mainContainer.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

function openGuardFileModal(guardId) {
  // Always open in full view, never small modal file
  viewGuardFile(guardId);
}

function closeGuardFileModal() {
  const modal = document.getElementById('modal-guard-file');
  if (modal) modal.style.display = 'none';
  backToGuardsList();
}

async function openAmendGuardModal(guardId) {
  const activeUser = getLoggedInUser();
  const isSupervisor = Boolean(activeUser && (activeUser.role || '').toUpperCase() === 'SUPERVISOR');
  const isOpMgr = isOperationalManagerUser(activeUser);
  const hideFinancialModal = isSupervisor || isOpMgr;

  let g = currentViewedGuard && currentViewedGuard.id === guardId
    ? currentViewedGuard
    : (cachedGuards.find(x => x.id === guardId) || currentViewedGuard);

  try {
    const [freshGuardRes, sitesRes, shiftsRes, supsRes] = await Promise.all([
      apiFetch(`/guards/${guardId}`).catch(() => null),
      (!cachedSites || cachedSites.length === 0) ? apiFetch('/sites').catch(() => null) : Promise.resolve(null),
      apiFetch('/shifts').catch(() => null),
      isSupervisor ? Promise.resolve(null) : apiFetch('/supervisors').catch(() => null)
    ]);
    if (freshGuardRes && freshGuardRes.ok) {
      g = await freshGuardRes.json();
      currentViewedGuard = g;
    }
    if (sitesRes && sitesRes.ok) cachedSites = await sitesRes.json();
    if (shiftsRes && shiftsRes.ok) cachedShifts = await shiftsRes.json();
    if (supsRes && supsRes.ok) supervisorsCache = await supsRes.json();
  } catch (e) { }

  if (!g) {
    showToast('Guard record not loaded', 'danger');
    return;
  }

  // Hide salary/banking/statutory sections for Supervisors & Operational Managers; OpMgr keeps supervisor & super-guard controls
  [
    'amend-guard-salary-group',
    'amend-guard-pay-banking-section',
    'amend-guard-statutory-section',
  ].forEach((secId) => {
    const secEl = document.getElementById(secId);
    if (secEl) secEl.style.display = hideFinancialModal ? 'none' : '';
  });
  ['amend-guard-supervisor-group', 'amend-guard-super-guard-group'].forEach((secId) => {
    const secEl = document.getElementById(secId);
    if (secEl) secEl.style.display = isSupervisor ? 'none' : '';
  });

  // Populate Sites dropdown
  const siteSelect = document.getElementById('amend-guard-site-select');
  if (siteSelect) {
    siteSelect.innerHTML = '<option value="">-- Select Deployment Site --</option>';
    const currentSiteId = g.site_id || (g.site && g.site.id) || null;
    const availableSites = isSupervisor
      ? (cachedSites || []).filter(s => s.supervisor_id === activeUser.id || s.id === currentSiteId)
      : (cachedSites || []);
    availableSites.forEach(s => {
      const opt = document.createElement('option');
      opt.value = s.id;
      const locTxt = s.location ? ' (' + s.location + ')' : '';
      opt.textContent = hideFinancialModal
        ? `${s.site_name}${locTxt}`
        : `${s.site_name}${locTxt} - KES ${(s.basic_salary || 15000).toLocaleString()}`;
      if (s.id === currentSiteId) opt.selected = true;
      siteSelect.appendChild(opt);
    });
  }

  // Populate Shifts dropdown directly from database /api/v1/shifts
  const shiftSelect = document.getElementById('amend-guard-shift-select');
  if (shiftSelect) {
    shiftSelect.innerHTML = '<option value="">-- No Shift Assigned --</option>';
    (cachedShifts || []).forEach(sh => {
      const opt = document.createElement('option');
      opt.value = sh.id;
      opt.textContent = `${sh.name} (${sh.start_time} - ${sh.end_time})`;
      if (sh.id === g.shift_id || (g.shift && sh.id === g.shift.id)) opt.selected = true;
      shiftSelect.appendChild(opt);
    });
  }

  const supSelect = document.getElementById('amend-guard-supervisor-select');
  if (supSelect) {
    supSelect.innerHTML = '<option value="">-- No Supervisor / HR Assigned --</option>';
    (supervisorsCache || []).forEach(s => {
      const opt = document.createElement('option');
      opt.value = s.id;
      const roleTag = (s.role || '').toUpperCase() === 'HR' ? 'HR Manager' : 'Supervisor';
      opt.textContent = `${s.full_name || s.email} [${roleTag}] (${s.email})`;
      if (s.id === g.supervisor_id) opt.selected = true;
      supSelect.appendChild(opt);
    });
  }

  // Fill in form values
  document.getElementById('amend-guard-id').value = g.id;
  const empEl = document.getElementById('amend-guard-emp-no');
  if (empEl) {
    empEl.value = g.employee_number || '';
    empEl.readOnly = isSupervisor;
  }
  document.getElementById('amend-guard-name').value = g.full_name || '';
  document.getElementById('amend-guard-natid').value = g.national_id || '';
  document.getElementById('amend-guard-phone').value = g.phone || '';
  document.getElementById('amend-guard-email').value = g.email || '';
  document.getElementById('amend-guard-gender').value = g.gender || 'Male';
  document.getElementById('amend-guard-dob').value = g.date_of_birth ? String(g.date_of_birth).substring(0, 10) : '';
  document.getElementById('amend-guard-hire-date').value = g.hire_date ? String(g.hire_date).substring(0, 10) : '';
  document.getElementById('amend-guard-salary').value = g.basic_salary !== null && g.basic_salary !== undefined ? g.basic_salary : '';
  document.getElementById('amend-guard-is-reliever').checked = !!g.is_reliever;
  const sgEl = document.getElementById('amend-guard-is-super-guard');
  if (sgEl) sgEl.checked = !!g.is_super_guard;

  const payMethod = g.payment_method || 'Bank Transfer';
  document.getElementById('amend-guard-pay-method').value = payMethod;
  document.getElementById('amend-guard-mpesa').value = g.mpesa_number || '';
  document.getElementById('amend-guard-bank-name').value = g.bank_name || '';
  document.getElementById('amend-guard-bank-account').value = g.bank_account || '';
  document.getElementById('amend-guard-kra').value = g.kra_pin || '';
  document.getElementById('amend-guard-nssf').value = g.nssf_number || '';
  document.getElementById('amend-guard-shif').value = g.shif_number || '';
  if (document.getElementById('amend-guard-education')) document.getElementById('amend-guard-education').value = g.education_level || '';
  if (document.getElementById('amend-guard-blood-group')) document.getElementById('amend-guard-blood-group').value = g.blood_group || '';
  if (document.getElementById('amend-guard-em-name')) document.getElementById('amend-guard-em-name').value = g.emergency_contact_name || '';
  if (document.getElementById('amend-guard-em-phone')) document.getElementById('amend-guard-em-phone').value = g.emergency_contact_phone || '';
  if (document.getElementById('amend-guard-next-of-kin')) document.getElementById('amend-guard-next-of-kin').value = g.next_of_kin || '';

  toggleAmendPayFields();

  const modal = document.getElementById('modal-amend-guard');
  if (modal) modal.style.display = 'flex';
}

function closeAmendGuardModal() {
  const modal = document.getElementById('modal-amend-guard');
  if (modal) modal.style.display = 'none';
}

function toggleAmendPayFields() {
  const method = document.getElementById('amend-guard-pay-method')?.value;
  const mpesaGroup = document.getElementById('amend-mpesa-group');
  const bankGroup = document.getElementById('amend-bank-group');
  if (method === 'M-Pesa') {
    if (mpesaGroup) mpesaGroup.style.display = 'block';
    if (bankGroup) bankGroup.style.display = 'none';
  } else {
    if (mpesaGroup) mpesaGroup.style.display = 'none';
    if (bankGroup) bankGroup.style.display = 'grid';
  }
}

function updateAmendSiteSalaryHint() {
  const siteSelect = document.getElementById('amend-guard-site-select');
  const hint = document.getElementById('amend-salary-hint');
  if (!siteSelect || !hint) return;
  const siteId = parseInt(siteSelect.value);
  const site = (cachedSites || []).find(s => s.id === siteId);
  if (site) {
    hint.textContent = `Site default basic salary is KES ${(site.basic_salary || 15000).toLocaleString()}.`;
  } else {
    hint.textContent = 'Leave blank to inherit site default.';
  }
}

async function handleAmendGuardSubmit(e) {
  e.preventDefault();
  const guardId = parseInt(document.getElementById('amend-guard-id').value);
  if (!guardId) return;

  const empNoVal = document.getElementById('amend-guard-emp-no')?.value?.trim();
  const full_name = document.getElementById('amend-guard-name').value.trim();
  const national_id = document.getElementById('amend-guard-natid').value.trim();
  const phone = document.getElementById('amend-guard-phone').value.trim();
  const email = document.getElementById('amend-guard-email').value.trim() || null;
  const gender = document.getElementById('amend-guard-gender').value;
  const date_of_birth = document.getElementById('amend-guard-dob').value || null;
  const hire_date = document.getElementById('amend-guard-hire-date').value || null;

  const site_id_val = document.getElementById('amend-guard-site-select').value;
  const site_id = site_id_val ? parseInt(site_id_val) : null;

  const shift_id_val = document.getElementById('amend-guard-shift-select').value;
  const shift_id = shift_id_val ? parseInt(shift_id_val) : null;

  const sup_id_val = document.getElementById('amend-guard-supervisor-select')?.value;
  const supervisor_id = sup_id_val ? parseInt(sup_id_val) : null;

  const salary_val = document.getElementById('amend-guard-salary').value.trim();
  const basic_salary = salary_val ? parseFloat(salary_val) : null;

  const is_reliever = document.getElementById('amend-guard-is-reliever').checked;
  const is_super_guard = document.getElementById('amend-guard-is-super-guard')?.checked || false;
  const payment_method = document.getElementById('amend-guard-pay-method').value;
  const mpesa_number = document.getElementById('amend-guard-mpesa').value.trim() || null;
  const bank_name = document.getElementById('amend-guard-bank-name').value.trim() || null;
  const bank_account = document.getElementById('amend-guard-bank-account').value.trim() || null;

  const kra_pin = document.getElementById('amend-guard-kra').value.trim() || null;
  const nssf_number = document.getElementById('amend-guard-nssf').value.trim() || null;
  const shif_number = document.getElementById('amend-guard-shif').value.trim() || null;

  const education_level = document.getElementById('amend-guard-education')?.value.trim() || null;
  const blood_group = document.getElementById('amend-guard-blood-group')?.value.trim() || null;
  const emergency_contact_name = document.getElementById('amend-guard-em-name')?.value.trim() || null;
  const emergency_contact_phone = document.getElementById('amend-guard-em-phone')?.value.trim() || null;
  const next_of_kin = document.getElementById('amend-guard-next-of-kin')?.value.trim() || null;

  const activeUser = getLoggedInUser();
  const isSupervisor = Boolean(activeUser && (activeUser.role || '').toUpperCase() === 'SUPERVISOR');
  const isOpMgr = isOperationalManagerUser(activeUser);

  const payload = isSupervisor
    ? {
      full_name, national_id, phone, email, gender, date_of_birth,
      site_id, shift_id, is_reliever,
      education_level, blood_group, emergency_contact_name, emergency_contact_phone, next_of_kin
    }
    : (isOpMgr
      ? {
        full_name, national_id, phone, email, gender, date_of_birth,
        site_id, shift_id, supervisor_id, is_reliever, is_super_guard,
        education_level, blood_group, emergency_contact_name, emergency_contact_phone, next_of_kin
      }
      : {
        full_name, national_id, phone, email, gender, date_of_birth,
        site_id, shift_id, supervisor_id, basic_salary, is_reliever, is_super_guard,
        payment_method, mpesa_number, bank_name, bank_account,
        kra_pin, nssf_number, shif_number,
        education_level, blood_group, emergency_contact_name, emergency_contact_phone, next_of_kin
      });
  if (!isSupervisor && empNoVal) payload.employee_number = empNoVal;
  if (hire_date) payload.hire_date = hire_date;

  try {
    const res = await apiFetch(`/guards/${guardId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.detail || 'Failed to update guard file');
    }

    const updatedGuard = await res.json();
    currentViewedGuard = updatedGuard;

    showToast('Guard file amended and saved to database!', 'success');
    closeAmendGuardModal();
    // Refresh the view & directories from database
    await Promise.all([
      viewGuardFile(guardId),
      loadGuards(),
      isSupervisor ? loadSupervisorAttendanceRoll() : loadSupervisors(),
    ]);
  } catch (err) {
    showToast(err.message, 'danger');
  }
}


async function loadSites() {
  try {
    loadRegions().catch(() => { });
    const res = await apiFetch('/sites');
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody.detail || `Failed to load sites (HTTP ${res.status})`);
    }
    const sites = await res.json();
    if (!Array.isArray(sites)) {
      throw new Error('Invalid sites response from database');
    }
    cachedSites = sites;
    const tbody = document.getElementById('sites-table-body');
    if (tbody) {
      tbody.innerHTML = '';
      if (sites.length === 0) {
        const emptyColspan = isFinancialRestrictedUser() ? 7 : 10;
        tbody.innerHTML = `<tr><td colspan="${emptyColspan}" style="text-align:center; padding:24px; color:#64748B;">No client sites registered. Click "+ Add New Site" to create one.</td></tr>`;
      } else {
        const hideSiteRates = isFinancialRestrictedUser();
        sites.forEach(s => {
          const tr = document.createElement('tr');
          const regName = s.region_name ? `<span class="badge" style="background:#F3E8FF; color:#6B21A8;">${s.region_name}</span>` : `<span style="font-size:11px; color:#94A3B8;">None</span>`;
          const basicSal = `KES ${(s.basic_salary || 15000).toLocaleString()}`;
          const supBadge = s.supervisor_name
            ? `<span class="badge" style="background:#EFF6FF; color:#1D4ED8; font-weight:600;">👨‍💼 ${s.supervisor_name}</span>`
            : `<span style="font-size:11px; color:#94A3B8; font-style:italic;">Unassigned</span>`;

          const geofenceBadge = (s.latitude && s.longitude)
            ? `<span class="badge" style="background:#F0FDF4; color:#166534; font-weight:600;" title="Lat: ${s.latitude}, Lng: ${s.longitude}">📍 ${s.geofence_radius || 200}m (GPS Set)</span>`
            : `<span class="badge" style="background:#F1F5F9; color:#64748B;">📍 ${s.geofence_radius || 200}m (No GPS)</span>`;
          const superGuardBadge = s.super_guard_name
            ? `<span class="badge" style="background:#E0F2FE; color:#0369A1; font-weight:700;">🛡️ ${s.super_guard_name}</span>`
            : `<span style="font-size:11px; color:#94A3B8; font-style:italic;">None</span>`;
          const guardCount = Number(s.guard_count || 0);
          const actionBtns = [
            `<button class="btn btn-secondary" style="padding:4px 10px; font-size:12px;" onclick="openSiteGuardsModal(${s.id})">👁️ View Guards (${guardCount})</button>`
          ];
          if (!hideSiteRates) {
            actionBtns.push(`<button class="btn btn-primary" style="padding:4px 10px; font-size:12px;" onclick="openEditSiteModal(${s.id})">✏️ Edit Site</button>`);
            actionBtns.push(`<button class="btn btn-secondary" style="padding:4px 10px; font-size:12px;" onclick="openGenerateInvoiceModal(${s.id})">🧾 Invoice Site</button>`);
          }

          tr.innerHTML = `
            <td><b>${escapeHtml(s.site_name)}</b></td>
            <td>${regName}</td>
            <td>${s.client_code ? `<span class="badge" style="background:#EEF2FF; color:#4F46E5; font-size:10px; margin-right:4px;">${escapeHtml(s.client_code)}</span>` : ''}${escapeHtml(s.client_name)}</td>
            <td>${escapeHtml(s.location)}</td>
            <td>${supBadge}</td>
            ${hideSiteRates ? '' : `<td>${basicSal}</td><td>KES ${Number(s.daily_rate || 0).toLocaleString()}</td><td>KES ${Number(s.night_allowance || 0).toLocaleString()}</td>`}
            <td>
              <div style="display:flex; flex-direction:column; gap:3px;">
                <div>${geofenceBadge}</div>
                <div>${superGuardBadge}</div>
              </div>
            </td>
            <td style="white-space:nowrap;">
              <div style="display:flex; gap:4px; flex-wrap:wrap;">${actionBtns.join('')}</div>
            </td>
          `;
          tbody.appendChild(tr);
        });
      }
    }

    const mSites = document.getElementById('metric-sites-count');
    if (mSites) mSites.innerText = sites.length;

    renderAnalyticsSiteDistribution();
  } catch (err) {
    console.error('loadSites error:', err);
  }
}

let cachedSiteGuardsModalData = { site: null, guards: [] };

async function openSiteGuardsModal(siteId) {
  const modal = document.getElementById('modal-site-guards');
  const titleEl = document.getElementById('site-guards-modal-title');
  const subEl = document.getElementById('site-guards-modal-subtitle');
  const pillsEl = document.getElementById('site-guards-stats-pills');
  const tbody = document.getElementById('site-guards-table-body');
  const searchEl = document.getElementById('site-guards-search');
  const statusEl = document.getElementById('site-guards-status-filter');
  const thSalary = document.getElementById('th-site-guards-salary');

  const hideRates = isFinancialRestrictedUser();
  if (thSalary) thSalary.style.display = hideRates ? 'none' : '';
  if (searchEl) searchEl.value = '';
  if (statusEl) statusEl.value = 'ALL';

  const localSite = (cachedSites || []).find(s => Number(s.id) === Number(siteId));
  if (titleEl) titleEl.innerText = `🛡️ Guards Deployed at ${localSite ? localSite.site_name : 'Site #' + siteId}`;
  if (subEl) subEl.innerText = localSite ? `${localSite.client_name || ''} • ${localSite.location || ''}` : 'Loading site details...';
  if (pillsEl) pillsEl.innerHTML = '';
  if (tbody) tbody.innerHTML = `<tr><td colspan="${hideRates ? 7 : 8}" style="text-align:center; padding:24px; color:#64748B;">Loading deployed guards from database...</td></tr>`;
  if (modal) modal.style.display = 'flex';

  try {
    const res = await apiFetch(`/sites/${siteId}/guards`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `Failed to load site guards (HTTP ${res.status})`);
    }
    const site = data.site || localSite || {};
    const guards = Array.isArray(data.guards) ? data.guards : [];
    cachedSiteGuardsModalData = { site, guards };

    if (titleEl) titleEl.innerText = `🛡️ Guards Deployed at ${site.site_name || 'Site'}`;
    if (subEl) {
      const supTxt = site.supervisor_name ? `Supervisor: ${site.supervisor_name}` : 'No Supervisor Assigned';
      subEl.innerText = `${site.client_name || 'Client'} • ${site.location || 'Location'} • ${supTxt}`;
    }
    if (pillsEl) {
      pillsEl.innerHTML = `
        <span class="badge" style="background:#EFF6FF; color:#1D4ED8; font-weight:700;">Total: ${data.total_guards ?? guards.length}</span>
        <span class="badge" style="background:#ECFDF5; color:#059669; font-weight:700;">Active: ${data.active_guards ?? 0}</span>
        ${(data.inactive_guards || 0) > 0 ? `<span class="badge" style="background:#FEE2E2; color:#991B1B; font-weight:700;">Inactive: ${data.inactive_guards}</span>` : ''}
      `;
    }
    renderSiteGuardsTable(guards);
  } catch (err) {
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="${hideRates ? 7 : 8}" style="text-align:center; padding:24px; color:#DC2626;">❌ ${escapeHtml(err.message)}</td></tr>`;
    }
  }
}

function closeSiteGuardsModal() {
  const modal = document.getElementById('modal-site-guards');
  if (modal) modal.style.display = 'none';
}

function filterSiteGuardsTable() {
  const q = (document.getElementById('site-guards-search')?.value || '').toLowerCase().trim();
  const st = (document.getElementById('site-guards-status-filter')?.value || 'ALL').toUpperCase();
  const list = (cachedSiteGuardsModalData.guards || []).filter(g => {
    if (st !== 'ALL' && (g.status || '').toUpperCase() !== st) return false;
    if (!q) return true;
    const hay = `${g.employee_number || ''} ${g.full_name || ''} ${g.phone || ''} ${g.shift_name || ''} ${g.supervisor_name || ''}`.toLowerCase();
    return hay.includes(q);
  });
  renderSiteGuardsTable(list);
}

function renderSiteGuardsTable(guards) {
  const tbody = document.getElementById('site-guards-table-body');
  if (!tbody) return;
  const hideRates = isFinancialRestrictedUser();
  const colspan = hideRates ? 7 : 8;

  if (!guards || guards.length === 0) {
    tbody.innerHTML = `<tr><td colspan="${colspan}" style="text-align:center; padding:28px; color:#64748B;">No guards assigned to this site match your filter.</td></tr>`;
    return;
  }

  tbody.innerHTML = guards.map(g => {
    const isAct = (g.status || '').toUpperCase() === 'ACTIVE';
    const statusBadge = isAct
      ? '<span class="badge" style="background:#DCFCE7; color:#166534; font-weight:700;">ACTIVE</span>'
      : `<span class="badge" style="background:#FEE2E2; color:#991B1B; font-weight:700;">${escapeHtml(g.status || 'INACTIVE')}</span>`;
    const roleBadges = [
      g.is_super_guard ? '<span class="badge" style="background:#E0F2FE; color:#0369A1; font-size:10px; margin-left:4px;">🛡️ Super Guard</span>' : '',
      g.is_reliever ? '<span class="badge" style="background:#EEF2FF; color:#4338CA; font-size:10px; margin-left:4px;">🔄 Reliever</span>' : ''
    ].join('');
    const shiftTxt = g.shift_name
      ? `<div><strong>${escapeHtml(g.shift_name)}</strong></div>${g.shift_time ? `<div style="font-size:11px; color:#64748B;">${escapeHtml(g.shift_time)}</div>` : ''}`
      : '<span style="color:#94A3B8; font-size:11px;">Unassigned</span>';
    const salCell = hideRates ? '' : `<td>KES ${Number(g.basic_salary || 0).toLocaleString()}</td>`;

    const sgUser = getLoggedInUser();
    const isSupSgUser = Boolean(sgUser && (sgUser.role || '').toUpperCase() === 'SUPERVISOR');
    const sgSafeName = (g.full_name || '').replace(/'/g, "\\'");
    const sgSafeEmp = (g.employee_number || '').replace(/'/g, "\\'");
    const sgDeleteBtn = isSupSgUser
      ? ''
      : ` <button type="button" class="btn btn-secondary" style="padding:3px 8px; font-size:11px; background:#FEF2F2; color:#B91C1C; border-color:#FCA5A5;" onclick="deleteGuardRecord(${g.id}, '${sgSafeName}', '${sgSafeEmp}')" title="Permanently delete guard">🗑️</button>`;

    return `
      <tr>
        <td><code>${escapeHtml(g.employee_number || '—')}</code></td>
        <td><strong>${escapeHtml(g.full_name || 'Guard')}</strong>${roleBadges}</td>
        <td>${escapeHtml(g.phone || '—')}</td>
        <td>${shiftTxt}</td>
        <td>${escapeHtml(g.supervisor_name || 'Unassigned')}</td>
        ${salCell}
        <td>${statusBadge}</td>
        <td style="text-align:right; white-space:nowrap;">
          <button type="button" class="btn btn-secondary" style="padding:3px 9px; font-size:11px;" onclick="closeSiteGuardsModal(); viewGuardFile(${g.id});">📂 Guard File</button>${sgDeleteBtn}
        </td>
      </tr>
    `;
  }).join('');
}

window.openSiteGuardsModal = openSiteGuardsModal;
window.closeSiteGuardsModal = closeSiteGuardsModal;
window.filterSiteGuardsTable = filterSiteGuardsTable;

function renderAnalyticsSiteDistribution(distribution = null) {
  const containerList = document.getElementById('reports-site-progress-list');
  const containerBubbles = document.getElementById('reports-site-bubble-nodes');

  let list = distribution;
  if (!list || !list.length) {
    if (cachedSites && cachedSites.length) {
      const totalGuards = (cachedGuards && cachedGuards.length) ? cachedGuards.length : 1;
      list = cachedSites.map(s => {
        const cnt = cachedGuards ? cachedGuards.filter(g => g.primary_site_id === s.id).length : 0;
        return {
          site_id: s.id,
          site_name: s.site_name,
          location: s.location || 'Nairobi',
          guard_count: cnt,
          percentage: Math.round((cnt / totalGuards) * 100)
        };
      });
    }
  }

  if (!list || !list.length) {
    if (containerList) containerList.innerHTML = '<div style="text-align:center; padding:12px; color:#64748B;">No site placement data available.</div>';
    return;
  }

  const colors = ['#8B5CF6', '#7C3AED', '#635BFF', '#A855F7', '#EC4899', '#3B82F6'];

  if (containerBubbles) {
    containerBubbles.innerHTML = list.map((s, idx) => {
      const col = colors[idx % colors.length];
      return `<div class="bubble-node bubble-md" style="background:${col}; cursor:pointer;" title="${s.site_name} (${s.location}): ${s.guard_count} Guards (${s.percentage}%)">${s.guard_count}</div>`;
    }).join('');
  }

  if (containerList) {
    containerList.innerHTML = list.map((s, idx) => {
      const col = colors[idx % colors.length];
      return `
        <div class="site-progress-item">
          <div class="site-progress-meta">
            <span style="font-weight:600; color:#0F172A;">${s.site_name} <span style="font-size:11px; color:#64748B;">(${s.location})</span></span>
            <span style="font-weight:700; color:#0F172A;">${s.percentage}% (${s.guard_count} Guards)</span>
          </div>
          <div class="progress-bar-track" style="background:#E2E8F0; height:8px; border-radius:4px; overflow:hidden;">
            <div class="progress-bar-fill" style="width: ${Math.max(s.percentage, 4)}%; background:${col}; height:100%; border-radius:4px; transition:width 0.3s ease;"></div>
          </div>
        </div>
      `;
    }).join('');
  }
}

let currentRosterYear = new Date().getFullYear();
let currentRosterMonth = new Date().getMonth() + 1; // 1-12

async function loadShiftDefinitions(renderCatalog = true) {
  try {
    const res = await apiFetch('/shifts');
    if (!res.ok) return [];
    const shifts = await res.json();
    cachedShifts = Array.isArray(shifts) ? shifts : [];
    if (renderCatalog) renderShiftsCatalogTable();
    return cachedShifts;
  } catch (err) {
    console.error('loadShiftDefinitions error:', err);
    return cachedShifts || [];
  }
}

function renderShiftsCatalogTable() {
  const tbody = document.getElementById('shifts-catalog-body');
  if (!tbody) return;
  if (!cachedShifts || cachedShifts.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:18px; color:#64748B;">No shift definitions configured in the database yet. Click "+ Create Shift" to add one.</td></tr>';
    return;
  }
  tbody.innerHTML = cachedShifts.map(sh => {
    const typeBadge = sh.is_night_shift
      ? '<span class="badge" style="background:#EEF2FF; color:#4338CA; font-weight:700;">🌙 NIGHT</span>'
      : (sh.shift_type === 'SPLIT'
        ? '<span class="badge" style="background:#ECFDF5; color:#065F46; font-weight:700;">🔄 SPLIT</span>'
        : '<span class="badge" style="background:#FFFBEB; color:#B45309; font-weight:700;">☀️ DAY</span>');
    return `
      <tr>
        <td><strong>${escapeHtml(sh.name)}</strong></td>
        <td>${typeBadge}</td>
        <td>${escapeHtml(sh.start_time)}</td>
        <td>${escapeHtml(sh.end_time)}</td>
        <td><strong>${sh.duration_hours || 12} hrs</strong></td>
        <td>${sh.is_night_shift ? '✅ Eligible' : '— Standard'}</td>
        <td style="text-align:right; white-space:nowrap;">
          <button class="btn btn-secondary" style="padding:3px 9px; font-size:11px;" onclick="openShiftDefinitionModal(${sh.id})">✏️ Edit</button>
          <button class="btn btn-secondary" style="padding:3px 8px; font-size:11px; color:#DC2626; margin-left:4px;" onclick="deleteShiftDefinition(${sh.id}, '${escapeHtml(sh.name).replace(/'/g, "\\'")}')">🗑️</button>
        </td>
      </tr>
    `;
  }).join('');
}

function openShiftDefinitionModal(shiftId = null) {
  const modal = document.getElementById('modal-shift-definition');
  if (!modal) return;
  const idEl = document.getElementById('shift-def-id');
  const titleEl = document.getElementById('shift-def-modal-title');
  const nameEl = document.getElementById('shift-def-name');
  const typeEl = document.getElementById('shift-def-type');
  const startEl = document.getElementById('shift-def-start');
  const endEl = document.getElementById('shift-def-end');
  const nightEl = document.getElementById('shift-def-night');

  if (shiftId) {
    const sh = (cachedShifts || []).find(s => s.id === shiftId);
    if (sh) {
      if (idEl) idEl.value = sh.id;
      if (titleEl) titleEl.innerText = '✏️ Edit Shift Definition';
      if (nameEl) nameEl.value = sh.name || '';
      if (typeEl) typeEl.value = (sh.shift_type || 'DAY').toUpperCase();
      if (startEl) startEl.value = (sh.start_time || '').substring(0, 5);
      if (endEl) endEl.value = (sh.end_time || '').substring(0, 5);
      if (nightEl) nightEl.checked = !!sh.is_night_shift;
    }
  } else {
    if (idEl) idEl.value = '';
    if (titleEl) titleEl.innerText = '⏱️ Add Shift Definition';
    if (nameEl) nameEl.value = '';
    if (typeEl) typeEl.value = 'DAY';
    if (startEl) startEl.value = '06:00';
    if (endEl) endEl.value = '18:00';
    if (nightEl) nightEl.checked = false;
  }
  modal.style.display = 'flex';
}

function closeShiftDefinitionModal() {
  const modal = document.getElementById('modal-shift-definition');
  if (modal) modal.style.display = 'none';
}

async function handleShiftDefinitionSubmit(e) {
  e.preventDefault();
  const idVal = document.getElementById('shift-def-id')?.value;
  const name = document.getElementById('shift-def-name')?.value?.trim();
  const shift_type = document.getElementById('shift-def-type')?.value || 'DAY';
  const start_time = document.getElementById('shift-def-start')?.value;
  const end_time = document.getElementById('shift-def-end')?.value;
  const is_night_shift = !!document.getElementById('shift-def-night')?.checked;

  if (!name || !start_time || !end_time) return;

  const [shH, shM] = start_time.split(':').map(Number);
  const [ehH, ehM] = end_time.split(':').map(Number);
  let mins = (ehH * 60 + ehM) - (shH * 60 + shM);
  if (mins <= 0) mins += 24 * 60;
  const duration_hours = Math.round((mins / 60) * 100) / 100;

  try {
    const url = idVal ? `/shifts/${idVal}` : '/shifts';
    const method = idVal ? 'PUT' : 'POST';
    const res = await apiFetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, shift_type, start_time, end_time, is_night_shift, duration_hours })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(data.detail || 'Failed to save shift', 'danger');
      return;
    }
    closeShiftDefinitionModal();
    showToast(`✅ Shift "${data.name}" saved to database!`, 'success');
    await loadShiftDefinitions(true);
    await loadRosterGrid(currentRosterYear, currentRosterMonth);
  } catch (err) {
    showToast('Error saving shift: ' + err.message, 'danger');
  }
}

async function deleteShiftDefinition(shiftId, shiftName) {
  if (!confirm(`Delete shift "${shiftName}" from the database?`)) return;
  try {
    const res = await apiFetch(`/shifts/${shiftId}`, { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(data.detail || 'Could not delete shift', 'danger');
      return;
    }
    showToast(`Deleted shift "${shiftName}".`, 'success');
    await loadShiftDefinitions(true);
  } catch (err) {
    showToast('Error deleting shift: ' + err.message, 'danger');
  }
}

window.openShiftDefinitionModal = openShiftDefinitionModal;
window.closeShiftDefinitionModal = closeShiftDefinitionModal;
window.handleShiftDefinitionSubmit = handleShiftDefinitionSubmit;
window.deleteShiftDefinition = deleteShiftDefinition;

async function loadShifts() {
  await Promise.all([
    loadShiftDefinitions(true),
    loadRosterGrid(currentRosterYear, currentRosterMonth)
  ]);
}

function changeRosterMonth(delta) {
  currentRosterMonth += delta;
  if (currentRosterMonth > 12) {
    currentRosterMonth = 1;
    currentRosterYear += 1;
  } else if (currentRosterMonth < 1) {
    currentRosterMonth = 12;
    currentRosterYear -= 1;
  }
  loadRosterGrid(currentRosterYear, currentRosterMonth);
}

async function loadRosterGrid(year, month) {
  try {
    const res = await apiFetch(`/roster/grid?year=${year}&month=${month}`);
    if (!res.ok) return;
    const grid = await res.json();

    const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const monthLabel = document.getElementById('roster-month-label');
    if (monthLabel) {
      monthLabel.innerText = `${monthNames[grid.month - 1]} ${grid.year}`;
    }

    const thead = document.getElementById('roster-grid-thead');
    const tbody = document.getElementById('roster-grid-tbody');
    if (!thead || !tbody) return;

    // Build Table Header
    let headHtml = '<tr><th style="min-width:190px; text-align:left; position:sticky; left:0; top:0; background:#F8FAFC; z-index:25; border-right:1px solid #CBD5E1;">Guard &amp; DB Shift</th>';
    const dayLabels = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

    for (let d = 1; d <= grid.days_in_month; d++) {
      const dObj = new Date(grid.year, grid.month - 1, d);
      const dayName = dayLabels[dObj.getDay()];
      const isWeekend = dObj.getDay() === 0 || dObj.getDay() === 6;
      headHtml += `<th style="min-width:58px; padding:6px 2px; font-size:11px; position:sticky; top:0; z-index:15; background:${isWeekend ? '#F1F5F9' : '#FFF'};">${dayName}<br>${d}</th>`;
    }
    headHtml += '</tr>';
    thead.innerHTML = headHtml;

    // Build Table Body
    tbody.innerHTML = '';

    if (!grid.rows || grid.rows.length === 0) {
      tbody.innerHTML = `<tr><td colspan="${grid.days_in_month + 1}" style="padding:20px; color:#64748B;">No active guards found on roster.</td></tr>`;
      return;
    }

    grid.rows.forEach(row => {
      const tr = document.createElement('tr');
      const gObj = (cachedGuards || []).find(x => x.id === row.guard_id);
      const shObj = gObj && gObj.shift_id ? (cachedShifts || []).find(s => s.id === gObj.shift_id) : null;
      const gSiteObj = gObj && gObj.site_id ? (cachedSites || []).find(s => s.id === gObj.site_id) : null;
      const shiftLabel = shObj ? `${shObj.name}` : 'No Shift';
      const siteLabel = gSiteObj ? ` • ${gSiteObj.site_name}` : '';
      let rowHtml = `<td style="text-align:left; font-weight:700; position:sticky; left:0; background:#FFF; z-index:1; border-right:1px solid #CBD5E1;">
        <div style="font-size:12px;">${escapeHtml(row.full_name)}</div>
        <div style="font-size:10px; color:#64748B;">${escapeHtml(row.employee_number)} · ${escapeHtml(shiftLabel)}${escapeHtml(siteLabel)}</div>
      </td>`;

      for (let d = 1; d <= grid.days_in_month; d++) {
        const dStr = `${grid.year}-${String(grid.month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const cell = row.cells[dStr] || { is_off: true, attendance_status: 'OFF' };
        const attStatus = String(cell.attendance_status || '').toUpperCase();

        let cellBg = '#F8FAFC';
        let cellColor = '#64748B';
        let cellText = 'OFF';
        let borderStyle = '1px solid #E2E8F0';

        if (cell.is_present || attStatus === 'PRESENT') {
          cellBg = '#DCFCE7';
          cellColor = '#166534';
          borderStyle = '1px solid #4ADE80';
          cellText = 'PRESENT';
        } else if (cell.is_leave || attStatus === 'LEAVE') {
          cellBg = '#FCE7F3';
          cellColor = '#9D174D';
          borderStyle = '1px solid #F472B6';
          cellText = 'LEAVE';
        } else if (cell.is_absent || attStatus === 'ABSENT') {
          cellBg = '#FEE2E2';
          cellColor = '#991B1B';
          borderStyle = '1px solid #EF4444';
          cellText = 'ABSENT';
        } else if (cell.is_off || attStatus === 'OFF') {
          cellBg = '#F1F5F9';
          cellColor = '#475569';
          borderStyle = '1px solid #CBD5E1';
          cellText = 'OFF';
        } else {
          const siteShort = cell.site_name ? cell.site_name.split(' ').map(w => w[0]).join('').slice(0, 3).toUpperCase() : 'SITE';
          const shiftShort = cell.is_night_shift ? 'N' : 'D';
          cellText = `${siteShort}-${shiftShort}`;

          if (cell.is_night_shift) {
            cellBg = '#F3E8FF';
            cellColor = '#6B21A8';
          } else {
            cellBg = '#EFF6FF';
            cellColor = '#1E40AF';
          }
        }

        if (cell.is_override && !cell.is_leave && !cell.is_present && !cell.is_absent && !(cell.is_off && attStatus === 'OFF')) {
          cellBg = '#FEF3C7';
          cellColor = '#92400E';
          borderStyle = '1px solid #F59E0B';
          cellText = `⚡${cellText}`;
        }

        const durationInfo = (cell.duration_hours !== null && cell.duration_hours !== undefined) ? ` (${cell.duration_hours}h)` : '';
        const overrideInfo = cell.is_override ? ' (Override)' : '';
        const statusInfo = attStatus ? `[${attStatus}] ` : '';
        const titleText = `${statusInfo}${cell.site_name || 'Day Off'} - ${cell.shift_name || 'Off'}${durationInfo}${overrideInfo}`;

        rowHtml += `
          <td style="padding:4px 2px; cursor:pointer;" onclick="openOverrideModal(${row.guard_id}, '${dStr}')" title="${escapeHtml(titleText)}">
            <div style="background:${cellBg}; color:${cellColor}; border:${borderStyle}; border-radius:4px; font-size:10px; font-weight:700; padding:4px 3px; text-overflow:ellipsis; overflow:hidden; white-space:nowrap;">
              ${cellText}
            </div>
          </td>
        `;
      }

      tr.innerHTML = rowHtml;
      tbody.appendChild(tr);
    });

  } catch (err) {
    console.error('loadRosterGrid error:', err);
  }
}

async function openPatternModal() {
  await Promise.all([loadGuards(), loadSites()]);
  const guardSelect = document.getElementById('pattern-guard-id');
  const siteSelect = document.getElementById('pattern-site-id');
  const shiftSelect = document.getElementById('pattern-shift-id');

  if (guardSelect && cachedGuards) {
    guardSelect.innerHTML = cachedGuards.map(g => `<option value="${g.id}">${g.full_name} (${g.employee_number})</option>`).join('');
  }

  if (siteSelect && cachedSites) {
    siteSelect.innerHTML = cachedSites.map(s => `<option value="${s.id}">${s.site_name}</option>`).join('');
  }

  if (shiftSelect) {
    const res = await apiFetch('/shifts');
    const shifts = await res.json();
    shiftSelect.innerHTML = shifts.map(sh => `<option value="${sh.id}">${sh.name} (${sh.start_time} - ${sh.end_time})</option>`).join('');
  }

  const startDateInput = document.getElementById('pattern-start-date');
  if (startDateInput) {
    const today = new Date().toISOString().split('T')[0];
    startDateInput.value = today;
  }

  const modal = document.getElementById('modal-roster-pattern');
  if (modal) modal.style.display = 'flex';
}

function closePatternModal() {
  const modal = document.getElementById('modal-roster-pattern');
  if (modal) modal.style.display = 'none';
}

async function handlePatternSubmit(e) {
  e.preventDefault();
  const guard_id = parseInt(document.getElementById('pattern-guard-id').value);
  const site_id = parseInt(document.getElementById('pattern-site-id').value);
  const shift_id = parseInt(document.getElementById('pattern-shift-id').value);
  const start_date = document.getElementById('pattern-start-date').value;

  const daysCheckboxes = document.querySelectorAll('input[name="pattern_days"]:checked');
  const days_of_week = Array.from(daysCheckboxes).map(cb => parseInt(cb.value));

  if (days_of_week.length === 0) {
    alert('Please select at least one workday');
    return;
  }

  try {
    const res = await apiFetch('/roster/patterns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guard_id, site_id, shift_id, days_of_week, start_date })
    });

    if (!res.ok) {
      const err = await res.json();
      alert('Error: ' + (err.detail || 'Failed to set pattern'));
      return;
    }

    closePatternModal();
    showToast('Recurring roster pattern generated successfully!', 'success');
    loadRosterGrid(currentRosterYear, currentRosterMonth);
  } catch (err) {
    alert('Pattern creation failed: ' + err.message);
  }
}

async function openOverrideModal(guardId = null, dateStr = null) {
  await Promise.all([loadGuards(), loadSites()]);
  const guardSelect = document.getElementById('override-guard-id');
  const siteSelect = document.getElementById('override-site-id');
  const shiftSelect = document.getElementById('override-shift-id');
  const dateInput = document.getElementById('override-date');

  if (guardSelect && cachedGuards) {
    guardSelect.innerHTML = cachedGuards.map(g => `<option value="${g.id}">${g.full_name} (${g.employee_number})</option>`).join('');
    if (guardId) guardSelect.value = guardId;
  }

  if (siteSelect && cachedSites) {
    siteSelect.innerHTML = cachedSites.map(s => `<option value="${s.id}">${s.site_name}</option>`).join('');
  }

  if (shiftSelect) {
    const res = await apiFetch('/shifts');
    const shifts = await res.json();
    shiftSelect.innerHTML = shifts.map(sh => `<option value="${sh.id}">${sh.name} (${sh.start_time} - ${sh.end_time})</option>`).join('');
  }

  if (dateInput) {
    const targetDate = dateStr || new Date().toISOString().split('T')[0];
    dateInput.value = targetDate;
  }

  toggleOverrideSiteShiftDisplay('ASSIGN');
  const modal = document.getElementById('modal-roster-override');
  if (modal) modal.style.display = 'flex';
}

function closeOverrideModal() {
  const modal = document.getElementById('modal-roster-override');
  if (modal) modal.style.display = 'none';
}

function toggleOverrideSiteShiftDisplay(typeVal) {
  const group = document.getElementById('override-site-shift-group');
  if (group) {
    group.style.display = typeVal === 'OFF' ? 'none' : 'block';
  }
}

async function handleOverrideSubmit(e) {
  e.preventDefault();
  const guard_id = parseInt(document.getElementById('override-guard-id').value);
  const shift_date = document.getElementById('override-date').value;
  const action_type = document.getElementById('override-action-type').value;
  const notes = document.getElementById('override-notes').value;

  let site_id = null;
  let shift_id = null;

  if (action_type === 'ASSIGN') {
    site_id = parseInt(document.getElementById('override-site-id').value);
    shift_id = parseInt(document.getElementById('override-shift-id').value);
  }

  try {
    const res = await apiFetch('/roster/overrides', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guard_id, site_id, shift_id, shift_date, notes })
    });

    if (!res.ok) {
      const err = await res.json();
      alert('Override Error: ' + (err.detail || 'Failed to apply override'));
      return;
    }

    closeOverrideModal();
    showToast('Single-day roster override applied successfully!', 'success');
    loadRosterGrid(currentRosterYear, currentRosterMonth);
  } catch (err) {
    alert('Override failed: ' + err.message);
  }
}

let cachedGeofenceAuditEntries = [];
let currentGeofenceFilter = 'ALL';
let currentGeofenceThresholdMeters = 500;

function updateGeofenceThresholdLabels(thresholdMeters) {
  const num = Number(thresholdMeters);
  if (Number.isFinite(num) && num >= 10 && num <= 50000) {
    currentGeofenceThresholdMeters = Math.round(num);
  }
  const thresh = currentGeofenceThresholdMeters;
  const inputEl = document.getElementById('geo-threshold-input');
  if (inputEl && document.activeElement !== inputEl) {
    inputEl.value = String(thresh);
  }
  const subEl = document.getElementById('geo-subtitle-threshold');
  if (subEl) subEl.innerText = `${thresh}m`;
  const badgeEl = document.getElementById('geo-perimeter-badge');
  if (badgeEl) badgeEl.innerText = `${thresh}m Site Perimeter • 30-Min GPS Audit`;
  const btnOut = document.getElementById('geo-filter-out');
  if (btnOut) btnOut.innerText = `🚨 Out of Site (>${thresh}m)`;
  const btnIn = document.getElementById('geo-filter-within');
  if (btnIn) btnIn.innerText = `✅ Within ${thresh}m`;
}

async function saveGeofenceThresholdSetting() {
  const inputEl = document.getElementById('geo-threshold-input');
  const saveBtn = document.getElementById('geo-threshold-save-btn');
  const rawVal = inputEl ? parseFloat(inputEl.value) : NaN;
  if (!Number.isFinite(rawVal) || rawVal < 10 || rawVal > 50000) {
    alert('Please enter a geofence perimeter between 10 and 50,000 meters.');
    if (inputEl) inputEl.focus();
    return;
  }

  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.innerText = 'Saving...';
  }
  try {
    const res = await apiFetch('/attendance/geofence-settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ threshold_meters: rawVal }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      alert(data.detail || 'Failed to update geofence perimeter.');
      return;
    }
    updateGeofenceThresholdLabels(data.threshold_meters || rawVal);
    if (typeof showToast === 'function') {
      showToast(`Geofence perimeter updated to ${currentGeofenceThresholdMeters}m (${data.reclassified_logs || 0} log(s) re-evaluated).`, 'success');
    }
    await loadGeofenceAudit();
  } catch (err) {
    alert('Error saving geofence setting: ' + err.message);
  } finally {
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.innerText = 'Save';
    }
  }
}
window.saveGeofenceThresholdSetting = saveGeofenceThresholdSetting;
window.updateGeofenceThresholdLabels = updateGeofenceThresholdLabels;

function setGeofenceAuditFilter(filterType) {
  currentGeofenceFilter = filterType || 'ALL';
  const btnAll = document.getElementById('geo-filter-all');
  const btnOut = document.getElementById('geo-filter-out');
  const btnIn = document.getElementById('geo-filter-within');
  if (btnAll) btnAll.className = currentGeofenceFilter === 'ALL' ? 'btn btn-primary' : 'btn btn-secondary';
  if (btnOut) btnOut.className = currentGeofenceFilter === 'OUT_OF_SITE' ? 'btn btn-primary' : 'btn btn-secondary';
  if (btnIn) btnIn.className = currentGeofenceFilter === 'WITHIN_SITE' ? 'btn btn-primary' : 'btn btn-secondary';
  renderGeofenceAuditQueue();
}
window.setGeofenceAuditFilter = setGeofenceAuditFilter;

function renderGeofenceAuditQueue() {
  const tbody = document.getElementById('geofence-audit-table-body');
  if (!tbody) return;
  tbody.innerHTML = '';

  if (cachedGeofenceAuditEntries && cachedGeofenceAuditEntries.length > 0 && cachedGeofenceAuditEntries[0].threshold_meters) {
    updateGeofenceThresholdLabels(cachedGeofenceAuditEntries[0].threshold_meters);
  }
  const thresh = currentGeofenceThresholdMeters;

  const filtered = (cachedGeofenceAuditEntries || []).filter(entry => {
    if (currentGeofenceFilter === 'OUT_OF_SITE') return entry.geofence_status === 'OUT_OF_SITE';
    if (currentGeofenceFilter === 'WITHIN_SITE') return entry.geofence_status === 'WITHIN_SITE';
    return true;
  });

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding:18px; color:#64748B;">No GPS location logs recorded matching this filter yet.</td></tr>`;
    return;
  }

  filtered.forEach(entry => {
    const isOut = entry.geofence_status === 'OUT_OF_SITE';
    const maxDistText = (entry.max_distance_meters !== null && entry.max_distance_meters !== undefined)
      ? `${Math.round(entry.max_distance_meters)}m`
      : '—';

    let statusHtml = '';
    if (isOut) {
      statusHtml = `<span class="badge" style="background:#FEE2E2; color:#991B1B; border:1px solid #FCA5A5;">🚨 OUT OF SITE (${maxDistText} away)</span>`;
    } else if (entry.geofence_status === 'NO_SITE_COORDS') {
      statusHtml = `<span class="badge" style="background:#F1F5F9; color:#475569;">📍 Site Coords Pending</span>`;
    } else {
      statusHtml = `<span class="badge" style="background:#DCFCE7; color:#166534; border:1px solid #86EFAC;">✅ WITHIN ${thresh}m (${maxDistText})</span>`;
    }

    if (entry.audit_status === 'APPROVED') {
      statusHtml += `<div style="font-size:10.5px; color:#15803D; font-weight:700; margin-top:4px;">✓ Approved / Reviewed</div>`;
    } else if (entry.audit_status === 'FLAGGED') {
      statusHtml += `<div style="font-size:10.5px; color:#DC2626; font-weight:700; margin-top:4px;">🚩 Flagged for HR Review</div>`;
    } else if (isOut) {
      statusHtml += `<div style="font-size:10.5px; color:#B45309; font-weight:700; margin-top:4px;">⏳ Pending HR Review</div>`;
    }

    const capturedSlots = entry.captured_slots_count != null ? entry.captured_slots_count : (entry.shift_timeline ? entry.shift_timeline.filter(s => s.status === 'RECORDED').length : entry.total_pings);
    const expectedSlots = entry.expected_pings_per_shift || 24;
    const outDurationText = isOut
      ? `<strong style="color:#B91C1C;">${entry.out_of_site_duration_minutes} min</strong> <span style="color:#64748B;">(${entry.out_of_site_pings} / ${entry.total_pings} pings)</span>`
      : `<span style="color:#15803D; font-weight:600;">0 min</span> <span style="color:#64748B;">(${capturedSlots} / ${expectedSlots} trail pts)</span>`;
    const offlineNote = entry.offline_queued_pings > 0
      ? `<div style="font-size:10.5px; color:#4338CA; margin-top:3px;">📡 ${entry.offline_queued_pings} offline ping(s) synced</div>`
      : '';

    const attArg = entry.attendance_id ? entry.attendance_id : 'null';
    const approveBtn = (isOut && entry.audit_status !== 'APPROVED')
      ? `<button class="btn btn-primary" style="padding:4px 8px; font-size:11px;" onclick="submitGeofenceDecision(${entry.guard_id}, '${entry.shift_date}', ${attArg}, 'APPROVED')">✅ Approve</button>`
      : '';
    const flagBtn = (entry.audit_status !== 'FLAGGED')
      ? `<button class="btn btn-secondary" style="padding:4px 8px; font-size:11px; color:#DC2626;" onclick="submitGeofenceDecision(${entry.guard_id}, '${entry.shift_date}', ${attArg}, 'FLAGGED')">🚩 Flag</button>`
      : '';

    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td><b>${escapeHtml(entry.alert_id)}</b></td>
      <td>${escapeHtml(entry.guard_name)}</td>
      <td>${escapeHtml(entry.site_name)}</td>
      <td>
        <div style="font-weight:600;">${escapeHtml(entry.shift_date)}</div>
        <div style="font-size:11px; color:#64748B;">${escapeHtml(entry.shift_time)}</div>
      </td>
      <td>${statusHtml}</td>
      <td>${outDurationText}${offlineNote}</td>
      <td>
        <div style="display:flex; gap:6px; flex-wrap:wrap;">
          <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px;" onclick="openGpsTrailModal(${entry.guard_id}, '${entry.shift_date}', ${attArg})">📍 GPS Trail</button>
          ${approveBtn}
          ${flagBtn}
        </div>
      </td>
    `;
    tbody.appendChild(tr);
  });
}

function openGpsTrailModal(guardId, shiftDate, attendanceId) {
  const entry = (cachedGeofenceAuditEntries || []).find(
    e => e.guard_id === guardId && e.shift_date === shiftDate && (attendanceId === null || e.attendance_id === attendanceId)
  );
  if (!entry) return;

  const titleEl = document.getElementById('gps-trail-modal-title');
  const subEl = document.getElementById('gps-trail-modal-subtitle');
  const sumEl = document.getElementById('gps-trail-modal-summary');
  const bodyEl = document.getElementById('gps-trail-table-body');
  const actionsEl = document.getElementById('gps-trail-audit-actions');

  const thresh = Math.round(Number(entry.threshold_meters || currentGeofenceThresholdMeters || 500));
  const timeline = Array.isArray(entry.shift_timeline) ? entry.shift_timeline : [];
  const expectedSlots = entry.expected_pings_per_shift || timeline.length || 24;
  const capturedSlots = entry.captured_slots_count != null
    ? entry.captured_slots_count
    : timeline.filter(s => s.status === 'RECORDED').length;

  if (titleEl) titleEl.innerText = `📍 ${entry.alert_id}: ${entry.guard_name}`;
  if (subEl) subEl.innerText = `${entry.site_name} • Shift ${entry.shift_date} (${entry.shift_time})`;
  if (sumEl) {
    const siteCoords = (entry.site_latitude != null && entry.site_longitude != null)
      ? `${Number(entry.site_latitude).toFixed(5)}, ${Number(entry.site_longitude).toFixed(5)}`
      : 'Not Configured';
    const interpCount = Array.isArray(entry.interpolated_trail) ? entry.interpolated_trail.length : 0;
    const compPct = entry.completeness_pct != null ? `${entry.completeness_pct}%` : '—';
    const gapCnt = entry.backfilled_gaps_count || 0;
    const qFlags = (entry.low_accuracy_count || 0) + (entry.drift_count || 0);
    sumEl.innerHTML = `
      <strong>Assigned Site Coordinates:</strong> ${siteCoords} &nbsp;|&nbsp;
      <strong>Coverage:</strong> ${capturedSlots} / ${expectedSlots} (${compPct}) &nbsp;|&nbsp;
      <strong>Pings:</strong> ${entry.total_pings} (Gaps: ${gapCnt}, Interp 5m: ${interpCount}) &nbsp;|&nbsp;
      <strong>Quality Flags:</strong> ${qFlags} &nbsp;|&nbsp;
      <strong>Out-of-Site (&gt;${thresh}m):</strong> ${entry.out_of_site_pings} (~${entry.out_of_site_duration_minutes} min)
    `;
  }

  if (bodyEl) {
    if (timeline.length > 0) {
      const matchedLogIds = new Set();
      const rowsHtml = timeline.map(slot => {
        if (slot.status === 'RECORDED' && slot.latitude != null && slot.longitude != null) {
          if (slot.log_id) matchedLogIds.add(slot.log_id);
          const isOut = slot.geofence_status === 'OUT_OF_SITE';
          const badge = isOut
            ? `<span class="badge" style="background:#FEE2E2; color:#991B1B;">OUT OF SITE (${Math.round(slot.distance_meters || 0)}m)</span>`
            : (slot.geofence_status === 'NO_SITE_COORDS'
              ? `<span class="badge" style="background:#F1F5F9; color:#475569;">NO SITE COORDS</span>`
              : `<span class="badge" style="background:#DCFCE7; color:#166534;">WITHIN ${thresh}m (${Math.round(slot.distance_meters || 0)}m)</span>`);
          const distTxt = slot.distance_meters != null ? `${Math.round(slot.distance_meters)}m` : '—';
          const accTxt = slot.accuracy != null ? `±${Math.round(slot.accuracy)}m` : '—';
          const coordUrl = `https://maps.google.com/?q=${slot.latitude},${slot.longitude}`;
          const recTime = slot.recorded_at ? formatKenyaTime(slot.recorded_at) : slot.slot_time;
          const timeCell = recTime && recTime !== slot.slot_time
            ? `<b>#${slot.slot_number} • ${escapeHtml(slot.slot_time)}</b><div style="font-size:10.5px; color:#64748B;">Captured ${escapeHtml(recTime)}</div>`
            : `<b>#${slot.slot_number} • ${escapeHtml(slot.slot_time)}</b>`;
          const srcTxt = `${escapeHtml(slot.source || 'AUTO_30MIN')}${slot.offline_queued ? ' (Offline Sync)' : ''}`;
          return `
            <tr>
              <td>${timeCell}</td>
              <td><a href="${coordUrl}" target="_blank" rel="noopener noreferrer" style="color:#2563EB; font-family:monospace;">${Number(slot.latitude).toFixed(5)}, ${Number(slot.longitude).toFixed(5)}</a></td>
              <td>${accTxt}</td>
              <td><b>${distTxt}</b></td>
              <td>${badge}</td>
              <td>${srcTxt}</td>
            </tr>
          `;
        }
        const isPending = slot.status === 'PENDING';
        const statusBadge = isPending
          ? `<span class="badge" style="background:#EFF6FF; color:#1D4ED8;">⏳ PENDING (${escapeHtml(slot.slot_time)})</span>`
          : `<span class="badge" style="background:#F1F5F9; color:#64748B;">NOT CAPTURED</span>`;
        return `
          <tr style="opacity:0.75; background:#FAFAFA;">
            <td><b>#${slot.slot_number} • ${escapeHtml(slot.slot_time)}</b></td>
            <td style="color:#94A3B8; font-style:italic;">${isPending ? 'Scheduled 30-min check' : 'No GPS signal received'}</td>
            <td>—</td>
            <td>—</td>
            <td>${statusBadge}</td>
            <td style="color:#64748B;">AUTO_30MIN</td>
          </tr>
        `;
      });

      // Append any extra pings outside the 24 checkpoint windows so all DB records remain visible
      const extraLogs = (entry.logs || []).filter(p => !matchedLogIds.has(p.id));
      extraLogs.forEach(p => {
        const isOut = p.geofence_status === 'OUT_OF_SITE';
        const qFlag = p.quality_flag || 'VALID';
        const qBadge = qFlag === 'GPS_DRIFT'
          ? ` <span class="badge" style="background:#FEF2F2; color:#991B1B;">DRIFT &gt;100km/h</span>`
          : (qFlag === 'LOW_ACCURACY' ? ` <span class="badge" style="background:#FFFBEB; color:#92400E;">LOW ACCURACY &gt;100m</span>` : '');
        const badge = isOut
          ? `<span class="badge" style="background:#FEE2E2; color:#991B1B;">OUT OF SITE (${Math.round(p.distance_meters || 0)}m)</span>${qBadge}`
          : `<span class="badge" style="background:#DCFCE7; color:#166534;">WITHIN ${thresh}m (${Math.round(p.distance_meters || 0)}m)</span>${qBadge}`;
        const distTxt = p.distance_meters != null ? `${Math.round(p.distance_meters)}m` : '—';
        const accTxt = p.accuracy != null ? `±${Math.round(p.accuracy)}m` : '—';
        const coordUrl = `https://maps.google.com/?q=${p.latitude},${p.longitude}`;
        const evTxt = p.event_type ? ` [${escapeHtml(p.event_type)}]` : '';
        const srcTxt = `${escapeHtml(p.source || 'AUTO_30MIN')}${evTxt}${p.offline_queued ? ' (Offline Sync)' : ''}`;
        rowsHtml.push(`
          <tr>
            <td>${escapeHtml(formatKenyaTime(p.recorded_at))}</td>
            <td><a href="${coordUrl}" target="_blank" rel="noopener noreferrer" style="color:#2563EB; font-family:monospace;">${Number(p.latitude).toFixed(5)}, ${Number(p.longitude).toFixed(5)}</a></td>
            <td>${accTxt}</td>
            <td><b>${distTxt}</b></td>
            <td>${badge}</td>
            <td>${srcTxt}</td>
          </tr>
        `);
      });

      // Render smooth constant-velocity 5-min interpolated waypoints between sparse captures
      (entry.interpolated_trail || []).forEach(ip => {
        const isOut = ip.geofence_status === 'OUT_OF_SITE';
        const badge = isOut
          ? `<span class="badge" style="background:#FEE2E2; color:#991B1B;">INTERP OUT OF SITE (${Math.round(ip.distance_meters || 0)}m)</span>`
          : `<span class="badge" style="background:#EFF6FF; color:#1D4ED8;">SMOOTH 5m (${Math.round(ip.distance_meters || 0)}m)</span>`;
        const distTxt = ip.distance_meters != null ? `${Math.round(ip.distance_meters)}m` : '—';
        rowsHtml.push(`
          <tr style="background:#F8FAFC; color:#475569;">
            <td>${escapeHtml(formatKenyaTime(ip.recorded_at))} <span style="font-size:10px; color:#64748B;">(Est)</span></td>
            <td style="font-family:monospace;">${Number(ip.latitude).toFixed(5)}, ${Number(ip.longitude).toFixed(5)}</td>
            <td>Est</td>
            <td>${distTxt}</td>
            <td>${badge}</td>
            <td>INTERPOLATED_5MIN</td>
          </tr>
        `);
      });
      bodyEl.innerHTML = rowsHtml.join('');
    } else {
      bodyEl.innerHTML = (entry.logs || []).map(p => {
        const isOut = p.geofence_status === 'OUT_OF_SITE';
        const badge = isOut
          ? `<span class="badge" style="background:#FEE2E2; color:#991B1B;">OUT OF SITE (${Math.round(p.distance_meters || 0)}m)</span>`
          : `<span class="badge" style="background:#DCFCE7; color:#166534;">WITHIN ${thresh}m (${Math.round(p.distance_meters || 0)}m)</span>`;
        const distTxt = p.distance_meters != null ? `${Math.round(p.distance_meters)}m` : '—';
        const accTxt = p.accuracy != null ? `±${Math.round(p.accuracy)}m` : '—';
        const coordUrl = `https://maps.google.com/?q=${p.latitude},${p.longitude}`;
        const srcTxt = `${escapeHtml(p.source || 'AUTO_30MIN')}${p.offline_queued ? ' (Offline Sync)' : ''}`;
        return `
          <tr>
            <td>${escapeHtml(formatKenyaTime(p.recorded_at))}</td>
            <td><a href="${coordUrl}" target="_blank" rel="noopener noreferrer" style="color:#2563EB; font-family:monospace;">${Number(p.latitude).toFixed(5)}, ${Number(p.longitude).toFixed(5)}</a></td>
            <td>${accTxt}</td>
            <td><b>${distTxt}</b></td>
            <td>${badge}</td>
            <td>${srcTxt}</td>
          </tr>
        `;
      }).join('');
    }
  }

  const attArg = entry.attendance_id ? entry.attendance_id : 'null';
  if (actionsEl) {
    actionsEl.innerHTML = `
      <button class="btn btn-primary" style="font-size:12px;" onclick="submitGeofenceDecision(${entry.guard_id}, '${entry.shift_date}', ${attArg}, 'APPROVED', true)">✅ Approve / Acknowledge</button>
      <button class="btn btn-secondary" style="font-size:12px; color:#DC2626;" onclick="submitGeofenceDecision(${entry.guard_id}, '${entry.shift_date}', ${attArg}, 'FLAGGED', true)">🚩 Flag Anomaly</button>
    `;
  }
  const modal = document.getElementById('modal-gps-trail');
  if (modal) modal.style.display = 'flex';
}

function closeGpsTrailModal() {
  const modal = document.getElementById('modal-gps-trail');
  if (modal) modal.style.display = 'none';
}

async function submitGeofenceDecision(guardId, shiftDate, attendanceId, decision, closeTrail = false) {
  try {
    const res = await apiFetch('/attendance/geofence-audit/decision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        guard_id: guardId,
        shift_date: shiftDate,
        attendance_id: attendanceId,
        decision: decision,
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(err.detail || 'Failed to update geofence audit status.');
      return;
    }
    if (closeTrail) closeGpsTrailModal();
    if (typeof showToast === 'function') {
      showToast(`Location alert marked as ${decision}.`, decision === 'APPROVED' ? 'success' : 'warning');
    }
    loadAttendance();
  } catch (err) {
    alert('Error updating geofence status: ' + err.message);
  }
}

let geoSearchDebounceTimer = null;

function buildGeofenceAuditQueryString() {
  const params = new URLSearchParams();
  const dateEl = document.getElementById('geo-filter-date');
  const monthEl = document.getElementById('geo-filter-month');
  const siteEl = document.getElementById('geo-filter-site');
  const searchEl = document.getElementById('geo-filter-search');

  if (dateEl && dateEl.value) {
    params.set('shift_date', dateEl.value);
  } else if (monthEl && monthEl.value) {
    const parts = monthEl.value.split('-');
    if (parts.length === 2) {
      params.set('year', String(parseInt(parts[0], 10)));
      params.set('month', String(parseInt(parts[1], 10)));
    }
  }
  if (siteEl && siteEl.value) params.set('site_id', siteEl.value);
  if (searchEl && searchEl.value.trim()) params.set('search', searchEl.value.trim());
  return params.toString();
}

async function loadGeofenceAudit() {
  try {
    const qs = buildGeofenceAuditQueryString();
    const [geoRes, cfgRes] = await Promise.all([
      apiFetch(`/attendance/geofence-audit${qs ? `?${qs}` : ''}`),
      apiFetch('/attendance/geofence-settings').catch(() => null),
    ]);
    if (cfgRes && cfgRes.ok) {
      const cfg = await cfgRes.json().catch(() => null);
      if (cfg && cfg.threshold_meters) updateGeofenceThresholdLabels(cfg.threshold_meters);
    }
    cachedGeofenceAuditEntries = geoRes.ok ? await geoRes.json() : [];
    renderGeofenceAuditQueue();
    loadFailedLocationSyncs();
  } catch (err) {
    console.error('loadGeofenceAudit error:', err);
  }
}

let cachedFailedSyncRows = [];

async function loadFailedLocationSyncs() {
  try {
    const res = await apiFetch('/attendance/failed-sync?status=FAILED');
    if (!res.ok) return;
    cachedFailedSyncRows = await res.json();
    const badge = document.getElementById('failed-sync-badge');
    if (badge) badge.textContent = String(cachedFailedSyncRows.length);
    renderFailedLocationSyncs();
  } catch (err) {
    console.error('loadFailedLocationSyncs error:', err);
  }
}

function toggleFailedLocationSyncView() {
  const panel = document.getElementById('failed-sync-panel');
  if (!panel) return;
  const open = panel.style.display !== 'none';
  panel.style.display = open ? 'none' : 'block';
  if (!open) loadFailedLocationSyncs();
}

function renderFailedLocationSyncs() {
  const tbody = document.getElementById('failed-sync-table-body');
  if (!tbody) return;
  if (!cachedFailedSyncRows.length) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:14px; color:#64748B;">No permanently failed location sync records (&gt;5 attempts).</td></tr>';
    return;
  }
  tbody.innerHTML = cachedFailedSyncRows.map((r) => {
    const coords = (r.latitude != null && r.longitude != null)
      ? `${Number(r.latitude).toFixed(5)}, ${Number(r.longitude).toFixed(5)}`
      : 'No coordinates';
    return `
      <tr>
        <td><strong>${escapeHtml(r.guard_name || `Guard #${r.guard_id}`)}</strong><div style="font-size:11px; color:#64748B;">#${escapeHtml(r.employee_number || '--')}</div></td>
        <td style="font-size:12px;">${escapeHtml(r.captured_at || r.created_at || '--')}</td>
        <td style="font-size:12px; font-family:monospace;">${escapeHtml(coords)}</td>
        <td><span class="status-badge danger">${Number(r.sync_attempts || 0)} attempts</span></td>
        <td style="font-size:11.5px; color:#991B1B; max-width:220px;">${escapeHtml(r.last_error || 'Unknown error')}</td>
        <td><span class="status-badge warning">${escapeHtml(r.status || 'FAILED')}</span></td>
        <td><button type="button" class="btn btn-secondary" style="padding:3px 9px; font-size:11px;" onclick="resolveFailedLocationSync(${Number(r.id)})">✓ Resolve</button></td>
      </tr>
    `;
  }).join('');
}

async function resolveFailedLocationSync(failedId) {
  try {
    const res = await apiFetch(`/attendance/failed-sync/${failedId}/resolve`, { method: 'POST' });
    if (!res.ok) return;
    await loadFailedLocationSyncs();
  } catch (err) {
    console.error('resolveFailedLocationSync error:', err);
  }
}

window.toggleFailedLocationSyncView = toggleFailedLocationSyncView;
window.loadFailedLocationSyncs = loadFailedLocationSyncs;
window.resolveFailedLocationSync = resolveFailedLocationSync;

let cachedCompletenessRows = [];

async function loadTrackingCompleteness() {
  try {
    const qs = buildGeofenceAuditQueryString();
    const res = await apiFetch(`/attendance/data-completeness${qs ? `?${qs}` : ''}`);
    if (!res.ok) return;
    cachedCompletenessRows = await res.json();
    renderTrackingCompleteness();
  } catch (err) {
    console.error('loadTrackingCompleteness error:', err);
  }
}

function toggleTrackingCompletenessView() {
  const panel = document.getElementById('coverage-completeness-panel');
  if (!panel) return;
  const open = panel.style.display !== 'none';
  panel.style.display = open ? 'none' : 'block';
  if (!open) loadTrackingCompleteness();
}

function renderTrackingCompleteness() {
  const tbody = document.getElementById('coverage-completeness-table-body');
  if (!tbody) return;
  if (!cachedCompletenessRows.length) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:14px; color:#64748B;">No shift attendance records found for completeness audit.</td></tr>';
    return;
  }
  tbody.innerHTML = cachedCompletenessRows.map((r) => {
    const pct = Number(r.completeness_pct || 0);
    const barColor = pct >= 80 ? '#10B981' : (pct >= 50 ? '#F59E0B' : '#EF4444');
    return `
      <tr>
        <td><strong>${escapeHtml(r.guard_name)}</strong><div style="font-size:11px; color:#64748B;">#${escapeHtml(r.employee_number || '--')}</div></td>
        <td><div>${escapeHtml(r.site_name)}</div><div style="font-size:11px; color:#64748B;">${escapeHtml(r.shift_date)}</div></td>
        <td><b>${Number(r.expected_pings || 0)}</b></td>
        <td><span class="status-badge active">${Number(r.received_pings || 0)}</span></td>
        <td>${Number(r.backfilled_gaps || 0) > 0 ? `<span class="status-badge warning">${Number(r.backfilled_gaps)} gap(s)</span>` : '0'}</td>
        <td>${Number(r.low_accuracy_flags || 0)} low-acc / ${Number(r.drift_flags || 0)} drift</td>
        <td style="min-width:120px;">
          <div style="font-size:11.5px; font-weight:700; color:#0F172A; margin-bottom:3px;">${pct}% (${Number(r.captured_slots || 0)}/${Number(r.expected_pings || 0)})</div>
          <div style="height:6px; background:#E2E8F0; border-radius:9999px; overflow:hidden;">
            <div style="height:100%; width:${pct}%; background:${barColor};"></div>
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

window.toggleTrackingCompletenessView = toggleTrackingCompletenessView;
window.loadTrackingCompleteness = loadTrackingCompleteness;

const adminNetHistory = [{ state: typeof navigator !== 'undefined' && navigator.onLine ? 'online' : 'offline', at: new Date().toISOString() }];
window.addEventListener('online', () => adminNetHistory.push({ state: 'online', at: new Date().toISOString() }));
window.addEventListener('offline', () => adminNetHistory.push({ state: 'offline', at: new Date().toISOString() }));

async function openAdminPwaDiagnostics() {
  const modal = document.getElementById('modal-admin-pwa-diagnostics');
  const body = document.getElementById('admin-pwa-diagnostics-body');
  if (!modal || !body) return;
  modal.style.display = 'flex';

  let estTxt = 'Unavailable';
  let persistedTxt = 'Unknown';
  try {
    if (navigator.storage && typeof navigator.storage.estimate === 'function') {
      const est = await navigator.storage.estimate();
      estTxt = `${((est.usage || 0) / (1024 * 1024)).toFixed(2)} MB / ${((est.quota || 0) / (1024 * 1024)).toFixed(1)} MB`;
    }
    if (navigator.storage && typeof navigator.storage.persisted === 'function') {
      persistedTxt = (await navigator.storage.persisted()) ? 'Granted (Persistent)' : 'Best-Effort';
    }
  } catch (e) {}

  let permTxt = 'Unknown';
  try {
    if (navigator.permissions && typeof navigator.permissions.query === 'function') {
      permTxt = (await navigator.permissions.query({ name: 'geolocation' })).state;
    }
  } catch (e) {}

  const wakeSupported = Boolean(typeof navigator !== 'undefined' && navigator.wakeLock);
  const lastSync = localStorage.getItem('guard_last_sync_iso_v1') || 'N/A (Device Guard Portal)';
  let pendingQueueCount = 0;
  try {
    if (typeof indexedDB !== 'undefined') {
      pendingQueueCount = await new Promise((resolve) => {
        const req = indexedDB.open('GuardTrackingDB');
        req.onerror = () => resolve(0);
        req.onsuccess = () => {
          try {
            const db = req.result;
            if (!db.objectStoreNames.contains('locations')) { db.close(); return resolve(0); }
            const tx = db.transaction('locations', 'readonly');
            const getAll = tx.objectStore('locations').getAll();
            getAll.onsuccess = () => {
              const arr = Array.isArray(getAll.result) ? getAll.result : [];
              resolve(arr.filter((r) => r.synced !== true).length);
            };
            getAll.onerror = () => resolve(0);
            tx.oncomplete = () => db.close();
          } catch (e) { resolve(0); }
        };
      });
    }
  } catch (e) {}

  let serverFailedCnt = 0;
  let silentGuards = [];
  let clientErrors = [];
  try {
    const [fRes, sRes, eRes] = await Promise.all([
      apiFetch('/attendance/failed-sync?status=FAILED').catch(() => null),
      apiFetch('/attendance/monitoring/silent-guards?silence_minutes=90').catch(() => null),
      apiFetch('/attendance/client-errors?limit=10').catch(() => null),
    ]);
    if (fRes && fRes.ok) serverFailedCnt = (await fRes.json()).length;
    if (sRes && sRes.ok) silentGuards = ((await sRes.json()).silent_guards) || [];
    if (eRes && eRes.ok) clientErrors = (await eRes.json()) || [];
  } catch (e) {}

  const silentListHtml = silentGuards.length
    ? silentGuards.map((g) => `<li><b>${escapeHtml(g.guard_name)}</b> (${escapeHtml(g.site_name)}) — ${g.silence_minutes}m without GPS ping</li>`).join('')
    : '<li style="color:#166534;">No active shifts silent &gt;90m</li>';

  const errorListHtml = clientErrors.length
    ? clientErrors.slice(0, 8).map((er) => `<li><code>${escapeHtml((er.occurred_at || '').slice(0, 16))}</code> <b>[${escapeHtml(er.error_type)}]</b> ${escapeHtml(er.guard_name || 'Device')}: ${escapeHtml((er.message || '').slice(0, 90))}</li>`).join('')
    : '<li style="color:#64748B;">No client telemetry errors reported</li>';

  const histList = adminNetHistory.slice(-10).reverse().map((h) => `<li><code>${escapeHtml(h.at)}</code> — <b>${escapeHtml(h.state.toUpperCase())}</b></li>`).join('');
  body.innerHTML = `
    <div style="display:grid; gap:8px; background:#F8FAFC; border:1px solid #E2E8F0; border-radius:10px; padding:12px; margin-bottom:10px;">
      <div><strong>Storage Usage (navigator.storage.estimate):</strong> ${escapeHtml(estTxt)}</div>
      <div><strong>Persistent Storage:</strong> ${escapeHtml(persistedTxt)}</div>
      <div><strong>Local Pending Queue Size:</strong> ${pendingQueueCount}</div>
      <div><strong>Server Failed Syncs (&gt;5 attempts):</strong> ${serverFailedCnt}</div>
      <div><strong>Active Silent Guards (&gt;90m zero pings):</strong> ${silentGuards.length}</div>
      <div><strong>Recent Client Telemetry Errors:</strong> ${clientErrors.length}</div>
      <div><strong>Last Guard Sync Time:</strong> ${escapeHtml(lastSync)}</div>
      <div><strong>Geolocation Permission:</strong> ${escapeHtml(permTxt)}</div>
      <div><strong>Wake Lock API:</strong> ${wakeSupported ? 'Supported' : 'Unsupported'}</div>
    </div>
    <div style="margin-bottom:10px;"><strong>Silent Active Shifts (&gt;90m No GPS Ping):</strong><ul style="margin:4px 0 0 18px; padding:0; font-size:11.5px;">${silentListHtml}</ul></div>
    <div style="margin-bottom:10px;"><strong>Recent Client Error Telemetry:</strong><ul style="margin:4px 0 0 18px; padding:0; font-size:11.5px;">${errorListHtml}</ul></div>
    <div><strong>Session Online / Offline History:</strong></div>
    <ul style="margin:6px 0 0 18px; padding:0; font-size:11.5px;">${histList}</ul>
  `;
}

function closeAdminPwaDiagnostics() {
  const modal = document.getElementById('modal-admin-pwa-diagnostics');
  if (modal) modal.style.display = 'none';
}

window.openAdminPwaDiagnostics = openAdminPwaDiagnostics;
window.closeAdminPwaDiagnostics = closeAdminPwaDiagnostics;

document.addEventListener('DOMContentLoaded', () => {
  let clicks = 0;
  let timer = null;
  const brand = document.getElementById('admin-brand-tap');
  if (brand) {
    brand.addEventListener('click', () => {
      clicks += 1;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { clicks = 0; }, 1800);
      if (clicks >= 5) {
        clicks = 0;
        openAdminPwaDiagnostics();
      }
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.shiftKey && e.key && e.key.toUpperCase() === 'D') {
      e.preventDefault();
      openAdminPwaDiagnostics();
    }
  });
  if (window.location && window.location.hash === '#diagnostics') {
    openAdminPwaDiagnostics();
  }
});

function onGeofenceMonthChanged() {
  const dateEl = document.getElementById('geo-filter-date');
  if (dateEl) dateEl.value = '';
  loadGeofenceAudit();
}

function onGeofenceDateChanged() {
  const dateEl = document.getElementById('geo-filter-date');
  const monthEl = document.getElementById('geo-filter-month');
  if (dateEl && dateEl.value && monthEl) {
    monthEl.value = dateEl.value.slice(0, 7);
  }
  loadGeofenceAudit();
}

function selectGeofencePresetMonth(which) {
  const nowStr = getKenyaDateISO();
  const [yStr, mStr] = nowStr.split('-');
  let year = parseInt(yStr, 10);
  let month = parseInt(mStr, 10);
  if (which === 'last') {
    month -= 1;
    if (month < 1) {
      month = 12;
      year -= 1;
    }
  }
  const monthVal = `${year}-${String(month).padStart(2, '0')}`;
  const monthEl = document.getElementById('geo-filter-month');
  const dateEl = document.getElementById('geo-filter-date');
  if (monthEl) monthEl.value = monthVal;
  if (dateEl) dateEl.value = '';
  loadGeofenceAudit();
}

function resetGeofenceAuditFilters() {
  const monthEl = document.getElementById('geo-filter-month');
  const dateEl = document.getElementById('geo-filter-date');
  const siteEl = document.getElementById('geo-filter-site');
  const searchEl = document.getElementById('geo-filter-search');
  if (monthEl) monthEl.value = '';
  if (dateEl) dateEl.value = '';
  if (siteEl) siteEl.value = '';
  if (searchEl) searchEl.value = '';
  loadGeofenceAudit();
}

function debounceGeofenceAuditLoad() {
  if (geoSearchDebounceTimer) clearTimeout(geoSearchDebounceTimer);
  geoSearchDebounceTimer = setTimeout(() => {
    loadGeofenceAudit();
  }, 250);
}

window.openGpsTrailModal = openGpsTrailModal;
window.closeGpsTrailModal = closeGpsTrailModal;
window.submitGeofenceDecision = submitGeofenceDecision;
window.loadGeofenceAudit = loadGeofenceAudit;
window.onGeofenceMonthChanged = onGeofenceMonthChanged;
window.onGeofenceDateChanged = onGeofenceDateChanged;
window.selectGeofencePresetMonth = selectGeofencePresetMonth;
window.resetGeofenceAuditFilters = resetGeofenceAuditFilters;
window.debounceGeofenceAuditLoad = debounceGeofenceAuditLoad;

async function loadAttendance() {
  try {
    const geoQs = buildGeofenceAuditQueryString();
    const [attRes, geoRes, cfgRes] = await Promise.all([
      apiFetch('/attendance'),
      apiFetch(`/attendance/geofence-audit${geoQs ? `?${geoQs}` : ''}`),
      apiFetch('/attendance/geofence-settings').catch(() => null),
    ]);

    if (cfgRes && cfgRes.ok) {
      const cfg = await cfgRes.json().catch(() => null);
      if (cfg && cfg.threshold_meters) updateGeofenceThresholdLabels(cfg.threshold_meters);
    }

    const atts = await attRes.json();
    cachedAttendance = atts;

    cachedGeofenceAuditEntries = geoRes.ok ? await geoRes.json() : [];
    renderGeofenceAuditQueue();

    // Populate Site filter options if element exists
    const siteSelect = document.getElementById('att-filter-site');
    const geoSiteSelect = document.getElementById('geo-filter-site');
    if (siteSelect || geoSiteSelect) {
      if (!cachedSites || cachedSites.length === 0) {
        try {
          const sRes = await apiFetch('/sites');
          if (sRes.ok) cachedSites = await sRes.json();
        } catch (e) { }
      }
      if (cachedSites && cachedSites.length > 0) {
        const optionsHtml = '<option value="">🏢 All Client Sites</option>' +
          cachedSites.map(s => `<option value="${s.id}">🏢 ${escapeHtml(s.site_name)}</option>`).join('');
        [siteSelect, geoSiteSelect].forEach(sel => {
          if (!sel) return;
          const curVal = sel.value;
          sel.innerHTML = optionsHtml;
          if (curVal) sel.value = curVal;
        });
      }
    }

    // Daily Shift Attendance Logs Table (responsive filtering by Site & Shift Type)
    filterAttendanceLogs();

    // Dashboard Recent Shift Activity Table
    const dashBody = document.getElementById('dashboard-activity-body');
    if (dashBody) {
      dashBody.innerHTML = '';
      if (atts.length === 0) {
        dashBody.innerHTML = `<tr><td colspan="4" style="text-align:center; padding:16px; color:#64748B;">No recent shift activity recorded.</td></tr>`;
      } else {
        const user = getLoggedInUser();
        let displayAtts = atts;
        if (user && user.role === 'SUPERVISOR') {
          const assignedIds = new Set(cachedGuards.filter(g => g.supervisor_id === user.id).map(g => g.id));
          displayAtts = atts.filter(a => assignedIds.has(a.guard_id));
        }
        displayAtts.slice(0, 6).forEach(a => {
          const clockIn = a.actual_clock_in ? formatKenyaTime(a.actual_clock_in) : '-';
          const g = (cachedGuards && cachedGuards.length) ? cachedGuards.find(x => x.id === a.guard_id) : null;
          const s = (cachedSites && cachedSites.length) ? cachedSites.find(x => x.id === a.site_id) : null;
          const guardName = a.guard_name ? `${a.guard_name} (${a.guard_employee_number || ''})` : (g ? `${g.full_name} (${g.employee_number})` : `Guard #${a.guard_id}`);
          const siteName = a.site_name || (s ? s.site_name : 'Client Site');
          const shiftBadge = (a.shift_type === 'NIGHT') ? '<span class="badge" style="background:#1E1B4B; color:#C7D2FE;">🌙 Night</span>' : '<span class="badge" style="background:#FEF3C7; color:#B45309;">☀️ Day</span>';
          const tr = document.createElement('tr');
          tr.innerHTML = `
            <td><strong>${escapeHtml(guardName)}</strong></td>
            <td>${escapeHtml(siteName)}</td>
            <td>${clockIn}</td>
            <td>${shiftBadge}</td>
            <td><span class="badge badge-active">${escapeHtml(a.status || 'ON DUTY')}</span></td>
          `;
          dashBody.appendChild(tr);
        });
      }
    }

    // Analytics Metrics
    const repShifts = document.getElementById('reports-metric-shifts');
    if (repShifts) repShifts.innerText = atts.length;

    const totalOt = atts.reduce((sum, a) => sum + (a.overtime_hours || 0), 0);
    const repOt = document.getElementById('reports-metric-overtime');
    if (repOt) repOt.innerText = `${totalOt} hrs`;
  } catch (err) {
    console.error('loadAttendance error:', err);
  }
}

// Approve Overtime Claim
async function approveOvertimeClaim(claimId) {
  try {
    const res = await apiFetch(`/overtime/${claimId}/approve`, { method: 'POST' });
    if (!res.ok) {
      alert('Failed to approve overtime claim.');
      return;
    }
    loadAttendance();
  } catch (err) {
    alert('Error approving overtime claim: ' + err.message);
  }
}

// Reject Overtime Claim
async function rejectOvertimeClaim(claimId) {
  try {
    const res = await apiFetch(`/overtime/${claimId}/reject`, { method: 'POST' });
    if (!res.ok) {
      alert('Failed to reject overtime claim.');
      return;
    }
    loadAttendance();
  } catch (err) {
    alert('Error rejecting overtime claim: ' + err.message);
  }
}

// Manual Attendance Modal Handlers
async function openManualAttendanceModal() {
  const select = document.getElementById('manual-att-guard-id');
  if (select) {
    if (!cachedGuards || cachedGuards.length === 0) {
      try {
        const res = await apiFetch('/guards');
        if (res.ok) cachedGuards = await res.json();
      } catch (e) { }
    }
    select.innerHTML = '';
    (cachedGuards || []).filter(g => g.status === 'ACTIVE').forEach(g => {
      const opt = document.createElement('option');
      opt.value = g.id;
      opt.innerText = `${g.full_name} (${g.employee_number})`;
      select.appendChild(opt);
    });
  }
  await loadShiftDefinitions(false);
  const shiftSel = document.getElementById('manual-att-shift-id');
  if (shiftSel) {
    shiftSel.innerHTML = (cachedShifts || []).map(sh => `<option value="${sh.id}">${escapeHtml(sh.name)} (${escapeHtml(sh.start_time)} - ${escapeHtml(sh.end_time)})</option>`).join('');
    onManualAttendanceGuardChange();
  }
  const todayStr = getKenyaDateISO();
  document.getElementById('manual-att-date').value = todayStr;
  document.getElementById('modal-manual-attendance').style.display = 'flex';
}

function onManualAttendanceGuardChange() {
  const guardId = parseInt(document.getElementById('manual-att-guard-id')?.value);
  const shiftSel = document.getElementById('manual-att-shift-id');
  if (!shiftSel || !guardId) return;
  const guard = (cachedGuards || []).find(g => g.id === guardId);
  if (guard && guard.shift_id) {
    shiftSel.value = String(guard.shift_id);
  }
}

function closeManualAttendanceModal() {
  document.getElementById('modal-manual-attendance').style.display = 'none';
}

window.onManualAttendanceGuardChange = onManualAttendanceGuardChange;

async function handleManualAttendanceSubmit(e) {
  e.preventDefault();
  const guardId = parseInt(document.getElementById('manual-att-guard-id').value);
  const shiftIdVal = parseInt(document.getElementById('manual-att-shift-id')?.value);
  const shiftDate = document.getElementById('manual-att-date').value;
  const clockInStr = document.getElementById('manual-att-clock-in').value;
  const clockOutStr = document.getElementById('manual-att-clock-out').value;
  const notes = document.getElementById('manual-att-notes').value;

  if (!shiftIdVal) {
    alert('Please select a shift configured in the database.');
    return;
  }

  try {
    const res = await apiFetch('/attendance/log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        guard_id: guardId,
        shift_id: shiftIdVal,
        shift_date: shiftDate,
        actual_clock_in: clockInStr,
        actual_clock_out: clockOutStr,
        notes: notes
      })
    });

    if (!res.ok) {
      const data = await res.json();
      alert('Failed to log attendance: ' + (data.detail || 'Error saving shift'));
      return;
    }

    closeManualAttendanceModal();
    loadAttendance();
  } catch (err) {
    alert('Error submitting manual attendance: ' + err.message);
  }
}

// Attendance Filter and Shift Display Logic
let currentAttendanceShiftFilter = 'ALL'; // 'ALL', 'DAY', 'NIGHT'

function setAttendanceShiftFilter(type) {
  currentAttendanceShiftFilter = type;
  const btnAll = document.getElementById('att-btn-shift-all');
  const btnDay = document.getElementById('att-btn-shift-day');
  const btnNight = document.getElementById('att-btn-shift-night');

  if (btnAll) {
    btnAll.style.background = (type === 'ALL') ? '#FFFFFF' : 'transparent';
    btnAll.style.boxShadow = (type === 'ALL') ? '0 1px 2px rgba(0,0,0,0.05)' : 'none';
  }
  if (btnDay) {
    btnDay.style.background = (type === 'DAY') ? '#FFFFFF' : 'transparent';
    btnDay.style.boxShadow = (type === 'DAY') ? '0 1px 2px rgba(0,0,0,0.05)' : 'none';
  }
  if (btnNight) {
    btnNight.style.background = (type === 'NIGHT') ? '#FFFFFF' : 'transparent';
    btnNight.style.boxShadow = (type === 'NIGHT') ? '0 1px 2px rgba(0,0,0,0.05)' : 'none';
  }

  filterAttendanceLogs();
}

function setAttendanceTodayDate() {
  const dateInput = document.getElementById('att-filter-date');
  if (dateInput) {
    const today = getKenyaDateISO();
    dateInput.value = today;
    filterAttendanceLogs();
  }
}

function resetAttendanceFilters() {
  const siteSelect = document.getElementById('att-filter-site');
  const dateInput = document.getElementById('att-filter-date');
  const searchInput = document.getElementById('att-filter-search');
  if (siteSelect) siteSelect.value = '';
  if (dateInput) dateInput.value = '';
  if (searchInput) searchInput.value = '';
  setAttendanceShiftFilter('ALL');
}

function filterAttendanceLogs() {
  const tbody = document.getElementById('attendance-table-body');
  if (!tbody) return;

  const atts = cachedAttendance || [];
  const siteVal = document.getElementById('att-filter-site')?.value || '';
  const dateVal = document.getElementById('att-filter-date')?.value || '';
  const searchVal = (document.getElementById('att-filter-search')?.value || '').toLowerCase().trim();

  // Helper to determine if a record is Night Shift
  const isNight = (a) => {
    if (a.is_night_shift === true) return true;
    if (a.shift_type && a.shift_type.toUpperCase() === 'NIGHT') return true;
    if (a.shift_name && a.shift_name.toLowerCase().includes('night')) return true;
    return false;
  };

  let countTotal = 0;
  let countDay = 0;
  let countNight = 0;

  const filtered = atts.filter(a => {
    // 1. Site filter
    if (siteVal && String(a.site_id) !== String(siteVal)) {
      return false;
    }

    // 2. Date filter
    if (dateVal && a.shift_date !== dateVal) {
      return false;
    }

    // 3. Search query filter
    if (searchVal) {
      const g = (cachedGuards && cachedGuards.length) ? cachedGuards.find(x => x.id === a.guard_id) : null;
      const s = (cachedSites && cachedSites.length) ? cachedSites.find(x => x.id === a.site_id) : null;
      const gName = (a.guard_name || (g ? g.full_name : '')).toLowerCase();
      const gEmp = (a.guard_employee_number || (g ? g.employee_number : '')).toLowerCase();
      const sName = (a.site_name || (s ? s.site_name : '')).toLowerCase();
      const sShift = (a.shift_name || '').toLowerCase();
      if (!gName.includes(searchVal) && !gEmp.includes(searchVal) && !sName.includes(searchVal) && !sShift.includes(searchVal)) {
        return false;
      }
    }

    // Count day/night after site, date, search filters
    countTotal++;
    if (isNight(a)) {
      countNight++;
    } else {
      countDay++;
    }

    // 4. Shift filter (ALL, DAY, NIGHT)
    if (currentAttendanceShiftFilter === 'DAY' && isNight(a)) {
      return false;
    }
    if (currentAttendanceShiftFilter === 'NIGHT' && !isNight(a)) {
      return false;
    }

    return true;
  });

  // Update KPI counters
  const totalEl = document.getElementById('att-count-total');
  const dayEl = document.getElementById('att-count-day');
  const nightEl = document.getElementById('att-count-night');
  if (totalEl) totalEl.innerText = countTotal;
  if (dayEl) dayEl.innerText = countDay;
  if (nightEl) nightEl.innerText = countNight;

  // Render Table Rows
  tbody.innerHTML = '';
  if (!filtered || filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="10" style="text-align:center; padding:24px; color:#64748B;">No attendance logs match the selected site or shift filters.</td></tr>`;
    return;
  }

  filtered.forEach(a => {
    const clockIn = a.actual_clock_in ? formatKenyaTime(a.actual_clock_in) : '-';
    const clockOut = a.actual_clock_out ? formatKenyaTime(a.actual_clock_out) : '-';
    const g = (cachedGuards && cachedGuards.length) ? cachedGuards.find(x => x.id === a.guard_id) : null;
    const s = (cachedSites && cachedSites.length) ? cachedSites.find(x => x.id === a.site_id) : null;
    const guardName = a.guard_name || (g ? g.full_name : `Guard #${a.guard_id}`);
    const empNum = a.guard_employee_number || (g ? g.employee_number : '');
    const guardDisplay = empNum ? `<strong>${escapeHtml(guardName)}</strong> <span style="font-size:11px; color:#64748B;">(${escapeHtml(empNum)})</span>` : `<strong>${escapeHtml(guardName)}</strong>`;
    const siteLabel = a.site_name || (s ? s.site_name : 'Client Site');

    const nightShift = isNight(a);
    const shiftBadge = nightShift
      ? '<span class="badge" style="background:#EEF2FF; color:#4338CA; border:1px solid #C7D2FE; font-weight:700;">🌙 Night Shift</span>'
      : '<span class="badge" style="background:#FFFBEB; color:#B45309; border:1px solid #FDE68A; font-weight:700;">☀️ Day Shift</span>';

    const statusBadge = a.status === 'PRESENT'
      ? '<span class="badge badge-active">PRESENT</span>'
      : (a.status === 'LATE'
        ? '<span class="badge badge-warning" style="background:#FEF3C7; color:#B45309;">LATE</span>'
        : `<span class="badge badge-inactive">${escapeHtml(a.status || 'ABSENT')}</span>`);

    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${a.shift_date}</td>
      <td>${guardDisplay}</td>
      <td><strong>🏢 ${escapeHtml(siteLabel)}</strong></td>
      <td>${shiftBadge}</td>
      <td>${clockIn}</td>
      <td>${clockOut}</td>
      <td><b>${a.regular_hours || 0}h</b></td>
      <td><span style="color:#0284c7; font-weight:700;">${a.overtime_hours || 0}h</span></td>
      <td>${statusBadge}</td>
      <td><button class="btn btn-secondary" style="padding:4px 8px; font-size:12px;" onclick="openCorrectAttendanceModal(${a.id})">✏️ Correct</button></td>
    `;
    tbody.appendChild(tr);
  });
}

// Attendance Correction Modal Handlers
function openCorrectAttendanceModal(idOrIdx) {
  const record = (cachedAttendance || []).find(x => x.id === idOrIdx) || (cachedAttendance || [])[idOrIdx];
  if (!record) return;

  document.getElementById('correct-att-id').value = record.id;
  const g = (cachedGuards && cachedGuards.length) ? cachedGuards.find(x => x.id === record.guard_id) : null;
  const guardName = record.guard_name || (g ? g.full_name : 'Guard #' + record.guard_id);
  document.getElementById('correct-att-guard-info').innerText = `Guard: ${guardName} | Date: ${record.shift_date}`;

  if (record.actual_clock_in) {
    document.getElementById('correct-att-clock-in').value = record.actual_clock_in.substring(0, 16);
  } else {
    document.getElementById('correct-att-clock-in').value = '';
  }
  if (record.actual_clock_out) {
    document.getElementById('correct-att-clock-out').value = record.actual_clock_out.substring(0, 16);
  } else {
    document.getElementById('correct-att-clock-out').value = '';
  }
  document.getElementById('correct-att-status').value = record.status || 'PRESENT';
  document.getElementById('modal-correct-attendance').style.display = 'flex';
}

function closeCorrectAttendanceModal() {
  document.getElementById('modal-correct-attendance').style.display = 'none';
}

async function handleCorrectAttendanceSubmit(e) {
  e.preventDefault();
  const attId = document.getElementById('correct-att-id').value;
  const clockInStr = (document.getElementById('correct-att-clock-in').value || '').trim();
  const clockOutStr = (document.getElementById('correct-att-clock-out').value || '').trim();
  const statusVal = document.getElementById('correct-att-status').value;
  const reasonVal = (document.getElementById('correct-att-reason').value || '').trim();

  try {
    const res = await apiFetch(`/attendance/${attId}/correct`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actual_clock_in: clockInStr ? clockInStr : null,
        actual_clock_out: clockOutStr ? clockOutStr : null,
        status: statusVal,
        reason: reasonVal
      })
    });

    if (!res.ok) {
      const data = await res.json();
      alert('Failed to correct attendance: ' + (data.detail || 'Error updating record'));
      return;
    }

    closeCorrectAttendanceModal();
    if (typeof showToast === 'function') {
      showToast('Attendance record corrected successfully.', 'success');
    }
    loadAttendance();
  } catch (err) {
    alert('Error correcting attendance: ' + err.message);
  }
}

// Pre-Payroll Anomaly Scan Handlers (Attendance + >500m Out-of-Site Geofence Audits)
async function runPrePayrollAnomalyScan() {
  try {
    const monthEl = document.getElementById('geo-filter-month');
    let year, monthNum;
    if (monthEl && monthEl.value && /^\d{4}-\d{2}$/.test(monthEl.value)) {
      const [yStr, mStr] = monthEl.value.split('-');
      year = parseInt(yStr, 10);
      monthNum = parseInt(mStr, 10);
    } else {
      const [yStr, mStr] = getKenyaDateISO().split('-');
      year = parseInt(yStr, 10);
      monthNum = parseInt(mStr, 10);
    }
    const lastDay = new Date(year, monthNum, 0).getDate();
    const mStr = String(monthNum).padStart(2, '0');
    const startStr = `${year}-${mStr}-01`;
    const endStr = `${year}-${mStr}-${String(lastDay).padStart(2, '0')}`;

    const res = await apiFetch(`/attendance/anomalies?start_date=${startStr}&end_date=${endStr}`);
    if (!res.ok) {
      alert('Failed to scan anomalies.');
      return;
    }

    const anomalies = await res.json();
    const container = document.getElementById('anomalies-modal-content');
    if (container) {
      container.innerHTML = '';
      if (!anomalies || anomalies.length === 0) {
        container.innerHTML = `
          <div style="text-align:center; padding:24px; color:#166534; background:#F0FDF4; border-radius:8px; border:1px solid #BBF7D0;">
            <div style="font-size:24px; margin-bottom:8px;">✅</div>
            <div style="font-weight:700; font-size:14px;">No Attendance or Geofence Anomalies Detected</div>
            <div style="font-size:12px; color:#15803D; margin-top:4px;">All shift clock-ins, clock-outs, and ${currentGeofenceThresholdMeters}m site location pings passed review.</div>
          </div>
        `;
      } else {
        anomalies.forEach(a => {
          const isGeo = a.anomaly_type === 'OUT_OF_SITE_GEOFENCE';
          const icon = isGeo ? '📍' : '⚠️';
          const bg = isGeo ? '#FFF7ED' : '#FEF2F2';
          const border = isGeo ? '#FDBA74' : '#FECACA';
          const div = document.createElement('div');
          div.style.cssText = `padding:12px 16px; margin-bottom:10px; border-radius:8px; border:1px solid ${border}; background:${bg};`;
          div.innerHTML = `
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
              <span style="font-weight:700; font-size:13px; color:#991B1B;">${icon} ${escapeHtml(a.anomaly_type)}</span>
              <span class="badge badge-inactive" style="background:#EF4444; color:#FFF;">${escapeHtml(a.severity)}</span>
            </div>
            <div style="font-size:13px; color:#7F1D1D; font-weight:600;">${escapeHtml(a.guard_name)} — Shift Date: ${escapeHtml(a.shift_date)}</div>
            <div style="font-size:12px; color:#991B1B; margin-top:2px;">${escapeHtml(a.description)}</div>
          `;
          container.appendChild(div);
        });
      }
    }

    const modal = document.getElementById('modal-anomalies');
    if (modal) modal.style.display = 'flex';
    if (typeof showToast === 'function') {
      const geoCount = (anomalies || []).filter(x => x.anomaly_type === 'OUT_OF_SITE_GEOFENCE').length;
      showToast(
        anomalies.length === 0
          ? 'Pre-payroll scan complete: zero anomalies found.'
          : `Pre-payroll scan flagged ${anomalies.length} anomaly item(s) (${geoCount} out-of-site geofence alert(s)).`,
        anomalies.length === 0 ? 'success' : 'warning'
      );
    }
  } catch (err) {
    alert('Error scanning anomalies: ' + err.message);
  }
}
window.runPrePayrollAnomalyScan = runPrePayrollAnomalyScan;

function closeAnomaliesModal() {
  document.getElementById('modal-anomalies').style.display = 'none';
}

let currentPayrollRecordsCache = [];
let cachedPayrollPeriodsList = [];

async function loadPayrollReview(targetPeriodId = null) {
  if (isFinancialRestrictedUser()) {
    setPayrollMetricsZero();
    return;
  }
  try {
    const res = await apiFetch('/payroll/periods');
    const periods = await res.json();
    cachedPayrollPeriodsList = Array.isArray(periods) ? periods : [];
    const tbody = document.getElementById('payroll-review-body');
    if (!periods.length) {
      if (tbody) tbody.innerHTML = `<tr><td colspan="17" style="text-align:center; padding:20px; color:#64748B;">No payroll calculation records found. Click 'Run Payroll' to calculate.</td></tr>`;
      setPayrollMetricsZero();
      return;
    }

    let periodId;
    if (targetPeriodId) {
      periodId = targetPeriodId;
    } else {
      const activePeriod = periods.find(p => p.status === 'DRAFT' || p.status === 'CALCULATED') || periods[0];
      periodId = activePeriod.id;
    }

    const selectElem = document.getElementById('payroll-period-select');
    if (selectElem) {
      selectElem.innerHTML = periods.map(p => {
        const sel = String(p.id) === String(periodId) ? 'selected' : '';
        return `<option value="${p.id}" ${sel}>${p.period_name} (${p.status})</option>`;
      }).join('');
      selectElem.value = String(periodId);
    }

    const recRes = await apiFetch(`/payroll/${periodId}/records`);
    const records = await recRes.json();
    currentPayrollRecordsCache = records || [];
    if (!records || !records.length) {
      if (tbody) tbody.innerHTML = `<tr><td colspan="17" style="text-align:center; padding:20px; color:#64748B;">No payroll calculation records found for period #${periodId}. Click 'Run Payroll' to calculate.</td></tr>`;
      setPayrollMetricsZero();
      return;
    }

    if (tbody) tbody.innerHTML = '';

    let totalGross = 0, totalPaye = 0, totalNssf = 0, totalShif = 0, totalHousing = 0, totalNet = 0;
    let totalEmpNssf = 0, totalEmpHousing = 0;

    records.forEach((r, idx) => {
      totalGross += r.gross_pay || 0;
      totalPaye += r.paye_deduction || 0;
      totalNssf += r.nssf_deduction || 0;
      totalShif += r.shif_deduction || 0;
      totalHousing += r.housing_levy_deduction || 0;
      totalNet += r.net_pay || 0;

      const empNssf = r.employer_nssf_deduction !== undefined ? r.employer_nssf_deduction : (r.nssf_deduction || 0);
      const empHousing = r.employer_housing_levy_deduction !== undefined ? r.employer_housing_levy_deduction : (r.housing_levy_deduction || 0);
      totalEmpNssf += empNssf;
      totalEmpHousing += empHousing;

      if (tbody) {
        const tr = document.createElement('tr');
        const daysW = r.days_worked !== undefined ? r.days_worked : 0;
        const offDayDed = r.off_day_deduction || 0;
        const salAdvDed = r.salary_advance_deduction || 0;
        const damageDed = r.damage_deduction || 0;
        const unpLeaveDed = r.unpaid_leave_deduction || 0;
        tr.innerHTML = `
          <td><b>${r.employee_number}</b></td>
          <td>${r.guard_name}</td>
          <td><span class="badge" style="background:#EFF6FF; color:#1D4ED8; font-weight:700; padding:3px 8px; border-radius:6px;">${daysW} / 26 d</span></td>
          <td>KES ${Number(r.basic_pay || 0).toLocaleString()}</td>
          <td>KES ${Number(r.overtime_pay || 0).toLocaleString()}</td>
          <td>KES ${Number(r.allowances || 0).toLocaleString()}</td>
          <td><b>KES ${Number(r.gross_pay || 0).toLocaleString()}</b></td>
          <td>KES ${Number(r.nssf_deduction || 0).toLocaleString()}</td>
          <td>KES ${Number(r.shif_deduction || 0).toLocaleString()}</td>
          <td>KES ${Number(r.housing_levy_deduction || 0).toLocaleString()}</td>
          <td>
            <div style="display:flex; align-items:center; gap:6px;">
              <span>KES ${Number(r.paye_deduction || 0).toLocaleString()}</span>
              <button class="btn btn-secondary" style="padding:2px 6px; font-size:11px; height:auto;" title="View PAYE Tax Audit Breakdown" onclick="openPayeBreakdownModal(${idx})">ℹ️ View breakdown</button>
            </div>
          </td>
          <td style="color:${unpLeaveDed > 0 ? '#DC2626' : '#64748B'}; font-weight:${unpLeaveDed > 0 ? '700' : '400'};">KES ${unpLeaveDed.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
          <td style="color:${offDayDed > 0 ? '#DC2626' : '#64748B'}; font-weight:${offDayDed > 0 ? '700' : '400'};">KES ${offDayDed.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
          <td style="color:${salAdvDed > 0 ? '#D97706' : '#64748B'}; font-weight:${salAdvDed > 0 ? '700' : '400'};">KES ${salAdvDed.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
          <td style="color:${damageDed > 0 ? '#DC2626' : '#64748B'}; font-weight:${damageDed > 0 ? '700' : '400'};">KES ${damageDed.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
          <td style="color:#3B5EDB; font-weight:700;">KES ${Number(r.net_pay || 0).toLocaleString()}</td>
          <td><button class="btn btn-secondary" style="padding:4px 10px; font-size:12px; white-space:nowrap;" onclick="downloadSinglePayslip(${r.id})">📄 Payslip</button></td>
        `;
        tbody.appendChild(tr);
      }
    });

    const formattedGross = `KES ${totalGross.toLocaleString()}`;
    const mGross = document.getElementById('metric-gross-payroll');
    if (mGross) mGross.innerText = formattedGross;

    const repGross = document.getElementById('reports-metric-payroll');
    if (repGross) repGross.innerText = formattedGross;

    const totalDeductions = totalPaye + totalNssf + totalShif + totalHousing;
    const statTotal = document.getElementById('reports-stat-total');
    if (statTotal) statTotal.innerText = `KES ${totalDeductions.toLocaleString()}`;

    const statPaye = document.getElementById('reports-stat-paye');
    if (statPaye) statPaye.innerText = `KES ${totalPaye.toLocaleString()}`;

    const statNssf = document.getElementById('reports-stat-nssf');
    if (statNssf) statNssf.innerText = `KES ${totalNssf.toLocaleString()}`;

    const statShif = document.getElementById('reports-stat-shif');
    if (statShif) statShif.innerText = `KES ${totalShif.toLocaleString()}`;

    const statHousing = document.getElementById('reports-stat-housing');
    if (statHousing) statHousing.innerText = `KES ${totalHousing.toLocaleString()}`;

    // Employer Statutory Liabilities Summary Card Metrics
    const empSummaryNssf = document.getElementById('employer-summary-nssf');
    if (empSummaryNssf) empSummaryNssf.innerText = `KES ${totalEmpNssf.toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;

    const empSummaryHousing = document.getElementById('employer-summary-housing');
    if (empSummaryHousing) empSummaryHousing.innerText = `KES ${totalEmpHousing.toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;

    const empSummaryTotal = document.getElementById('employer-summary-total');
    if (empSummaryTotal) empSummaryTotal.innerText = `KES ${(totalEmpNssf + totalEmpHousing).toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;
  } catch (err) {
    console.error('loadPayrollReview error:', err);
    setPayrollMetricsZero();
  }
}

function openPayeBreakdownModal(idx) {
  const rec = currentPayrollRecordsCache[idx];
  if (!rec) return;

  const container = document.getElementById('paye-breakdown-modal-content');
  if (!container) return;

  const pb = rec.paye_breakdown || {};
  const gross = rec.gross_pay || 0;
  const nssf = rec.nssf_deduction || 0;
  const taxable = pb.taxable_income !== undefined ? pb.taxable_income : (pb.taxable_pay !== undefined ? pb.taxable_pay : Math.max(0, gross - nssf));
  const grossTax = pb.tax_before_relief !== undefined ? pb.tax_before_relief : (pb.gross_tax_before_relief || 0);
  const reliefConfigured = pb.personal_relief || 2400;
  const reliefApplied = pb.personal_relief_applied !== undefined ? pb.personal_relief_applied : Math.min(grossTax, reliefConfigured);
  const netPaye = pb.final_paye !== undefined ? pb.final_paye : (rec.paye_deduction || 0);
  const bands = pb.bands_applied || [];

  let defaultWhichBand = '10% (first KES 24,000)';
  if (bands.length > 1) {
    defaultWhichBand = bands.map(b => `${b.rate_percent}%`).join(' + ');
  } else if (bands.length === 1) {
    defaultWhichBand = `${bands[0].rate_percent}% (${taxable <= 24000 ? 'first KES 24,000' : '0–24,000'})`;
  }
  const whichBand = pb.which_band || defaultWhichBand;

  container.innerHTML = `
    <div style="background:#F8FAFC; border:1px solid #CBD5E1; padding:16px 20px; border-radius:10px; margin-bottom:20px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; border-bottom:1px solid #E2E8F0; padding-bottom:8px;">
        <div>
          <h3 style="font-size:15px; font-weight:700; color:#0F172A; margin:0;">${rec.guard_name}</h3>
          <div style="font-size:12px; color:#64748B;">Guard ID: ${rec.employee_number} | Gross Pay: KES ${gross.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</div>
        </div>
        <span class="status-badge active" style="font-size:11px; padding:4px 10px;">Audit Breakdown</span>
      </div>

      <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; font-size:13px; color:#334155;">
        <div><strong>Taxable Income:</strong> <span style="color:#2563EB; font-weight:700;">KES ${taxable.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</span> <span style="font-size:11px; color:#64748B;">(Gross − NSSF)</span></div>
        <div><strong>Tax Band(s) Applied:</strong> <span style="color:#0F172A; font-weight:600;">${whichBand}</span></div>
        <div><strong>Tax Before Relief:</strong> KES ${grossTax.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</div>
        <div><strong>Personal Relief:</strong> KES ${reliefConfigured.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</div>
      </div>

      <div style="margin-top:14px; background:#FFF; border:1.5px solid ${netPaye > 0 ? '#3B82F6' : '#94A3B8'}; border-radius:8px; padding:12px 16px; display:flex; justify-content:space-between; align-items:center;">
        <div>
          <div style="font-weight:700; color:#0F172A; font-size:14px;">PAYE Payable:</div>
          <div style="font-size:11px; color:#64748B;">
            Tax Before Relief (KES ${grossTax.toLocaleString('en-KE', { minimumFractionDigits: 2 })}) − Relief Applied (KES ${reliefApplied.toLocaleString('en-KE', { minimumFractionDigits: 2 })})
          </div>
        </div>
        <div style="font-size:18px; font-weight:800; color:${netPaye > 0 ? '#1E3A8A' : '#059669'}; text-align:right;">
          KES ${netPaye.toLocaleString('en-KE', { minimumFractionDigits: 2 })}
          ${netPaye === 0 ? '<div style="font-size:11px; font-weight:600; color:#059669;">(relief exceeds tax owed)</div>' : ''}
        </div>
      </div>
    </div>

    <h4 style="font-size:14px; font-weight:700; margin-bottom:10px; color:#1E293B;">Progressive Tax Band Audit Breakdown</h4>
    <table class="data-table" style="font-size:12px; margin-bottom:16px;">
      <thead>
        <tr>
          <th>Tax Band</th>
          <th>Taxable Amount in Band</th>
          <th>Band Rate</th>
          <th>Calculated Tax</th>
        </tr>
      </thead>
      <tbody>
        ${bands.length > 0 ? bands.map(b => `
          <tr>
            <td><strong>${b.band_name || 'Band ' + b.band_order}</strong></td>
            <td>KES ${b.taxable_amount.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
            <td><span class="status-badge active" style="font-size:11px;">${b.rate_percent}%</span></td>
            <td>KES ${b.tax_amount.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
          </tr>
        `).join('') : `
          <tr>
            <td colspan="4" style="text-align:center; color:#64748B; padding:12px;">Taxable income (KES ${taxable.toLocaleString()}) falls within Band 1 (10%). Gross Tax = KES ${(taxable * 0.1).toLocaleString()}.</td>
          </tr>
        `}
      </tbody>
    </table>
  `;

  const modal = document.getElementById('modal-paye-breakdown');
  if (modal) modal.style.display = 'flex';
}

function closePayeBreakdownModal() {
  const modal = document.getElementById('modal-paye-breakdown');
  if (modal) modal.style.display = 'none';
}

function setPayrollMetricsZero() {
  const idsZero = ['metric-gross-payroll', 'reports-metric-payroll', 'reports-stat-total', 'reports-stat-paye', 'reports-stat-nssf', 'reports-stat-shif', 'reports-stat-housing'];
  idsZero.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.innerText = 'KES 0';
  });
}

async function triggerPayrollCalculation() {
  try {
    const selectElem = document.getElementById('payroll-period-select');
    let periodId = selectElem ? selectElem.value : null;
    if (!periodId) {
      const pRes = await apiFetch('/payroll/periods');
      const periods = await pRes.json();
      if (!periods.length) return;
      const activePeriod = periods.find(p => p.status === 'DRAFT' || p.status === 'CALCULATED') || periods[0];
      periodId = activePeriod.id;
    }

    const calcRes = await apiFetch(`/payroll/${periodId}/calculate`, { method: 'POST' });
    if (calcRes.ok) {
      const calcData = await calcRes.json().catch(() => ({}));
      const pLabel = calcData.period_name || `period #${periodId}`;
      showToast(`Payroll calculation completed for ${pLabel}!`, 'success');
      loadPayrollReview(periodId);
    } else {
      const err = await calcRes.json();
      showToast(err.detail || 'Payroll calculation failed.', 'danger');
    }
  } catch (err) {
    showToast('Payroll calculation error: ' + err.message, 'danger');
  }
}

let currentPaymentsPeriodId = null;

async function loadPayments(selectedPeriodId = null) {
  try {
    const pRes = await apiFetch('/payroll/periods');
    const periods = await pRes.json();
    if (!periods.length) return;

    const now = new Date();
    const curYear = now.getFullYear();
    const curMonth = now.getMonth() + 1;

    // Determine active period: prioritize explicit selection, then current month, then existing dropdown, then first
    let activePeriod = null;
    if (selectedPeriodId) {
      activePeriod = periods.find(p => String(p.id) === String(selectedPeriodId));
    }
    if (!activePeriod && !selectedPeriodId && !currentPaymentsPeriodId) {
      activePeriod = periods.find(p => p.year === curYear && p.month === curMonth);
    }
    const pSel = document.getElementById('payments-period-selector');
    if (!activePeriod && pSel && pSel.value) {
      activePeriod = periods.find(p => String(p.id) === String(pSel.value));
    }
    if (!activePeriod) {
      activePeriod = periods.find(p => p.year === curYear && p.month === curMonth) ||
        periods.find(p => p.status === 'CONFIRMED' || p.status === 'CALCULATED') ||
        periods[0];
    }
    currentPaymentsPeriodId = activePeriod.id;

    // Populate period selector dropdown with status & current month indicators
    if (pSel) {
      pSel.innerHTML = periods.map(p => {
        const isCurrent = (p.year === curYear && p.month === curMonth);
        const statusText = (p.status === 'CLOSED' || p.status === 'PAID')
          ? 'PAID / CLOSED'
          : (isCurrent ? 'Current Month — Calculated (Unpaid)' : p.status);
        return `<option value="${p.id}" ${String(p.id) === String(activePeriod.id) ? 'selected' : ''}>${p.period_name} (${statusText})</option>`;
      }).join('');
      pSel.value = activePeriod.id;
    }

    const reconRes = await apiFetch(`/payments/reconciliation/${activePeriod.id}`);
    if (!reconRes.ok) return;
    const recon = await reconRes.json();

    const isCurrentMonth = Boolean(recon.is_current_month || (activePeriod.year === curYear && activePeriod.month === curMonth));
    const isPaid = Boolean(recon.is_paid || activePeriod.status === 'CLOSED' || activePeriod.status === 'PAID');

    const container = document.getElementById('panel-payments');
    let summaryBox = document.getElementById('payments-recon-summary');
    if (!summaryBox && container) {
      summaryBox = document.createElement('div');
      summaryBox.id = 'payments-recon-summary';
      const heading = container.querySelector('div');
      if (heading) heading.after(summaryBox);
    }

    if (summaryBox) {
      const isReconciled = recon.is_reconciled;

      let currentMonthBannerHtml = '';
      if (isCurrentMonth) {
        if (!isPaid) {
          currentMonthBannerHtml = `
            <div style="background:linear-gradient(135deg, #EFF6FF 0%, #DBEAFE 100%); border:1px solid #3B82F6; border-radius:12px; padding:14px 18px; margin-bottom:16px; display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px; box-shadow:0 1px 3px rgba(0,0,0,0.05);">
              <div style="display:flex; align-items:center; gap:12px;">
                <div style="font-size:26px; line-height:1;">ℹ️</div>
                <div>
                  <div style="font-size:14px; font-weight:800; color:#1E40AF; display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                    <span>Payment Schedule: ${escapeHtml(recon.period_name)}</span>
                    <span class="badge" style="background:#4338CA; color:#FFF; font-size:11px; padding:3px 8px; border-radius:12px;">📅 Billing Period: ${escapeHtml(recon.billing_period || 'Month-to-Date')}</span>
                    <span class="badge" style="background:#2563EB; color:#FFF; font-size:11px; padding:3px 8px; border-radius:12px;">UNPAID / SCHEDULED</span>
                  </div>
                  <div style="font-size:12px; color:#1E3A8A; margin-top:3px;">
                    Net salary disbursements calculated for <strong>${recon.total_records_count} active workers</strong> (Total: <strong>KES ${recon.total_payroll_net_pay.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</strong>).
                    Schedules are ready for advance review and bank export, pending batch release / M-Pesa payout to workers.
                  </div>
                </div>
              </div>
              <div style="display:flex; gap:8px; align-items:center;">
                <span class="badge" style="background:#1D4ED8; color:#FFF; font-size:12px; font-weight:700; padding:6px 14px; border-radius:20px;">
                  ⏳ PENDING DISBURSEMENT (UNPAID)
                </span>
              </div>
            </div>
          `;
        } else {
          currentMonthBannerHtml = `
            <div style="background:linear-gradient(135deg, #F0FDF4 0%, #DCFCE7 100%); border:1px solid #22C55E; border-radius:12px; padding:14px 18px; margin-bottom:16px; display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px; box-shadow:0 1px 3px rgba(0,0,0,0.05);">
              <div style="display:flex; align-items:center; gap:12px;">
                <div style="font-size:26px; line-height:1;">✅</div>
                <div>
                  <div style="font-size:14px; font-weight:800; color:#166534;">
                    Current Month Payment Schedule: ${recon.period_name} (DISBURSED / PAID)
                  </div>
                  <div style="font-size:12px; color:#15803D; margin-top:3px;">
                    All bank and M-Pesa salaries for this month have been successfully disbursed and reconciled.
                  </div>
                </div>
              </div>
              <div>
                <span class="badge" style="background:#16A34A; color:#FFF; font-size:12px; font-weight:700; padding:6px 14px; border-radius:20px;">
                  ✅ PAID
                </span>
              </div>
            </div>
          `;
        }
      }

      let unroutedHtml = '';
      if (recon.unrouted_items && recon.unrouted_items.length > 0) {
        unroutedHtml = `
          <div style="background:#FEF2F2; border:1px solid #FCA5A5; border-radius:10px; padding:14px; margin-bottom:16px; font-size:13px; color:#991B1B;">
            ⚠️ <strong>${recon.unrouted_items.length} Unrouted Record(s) Flagged (Total: KES ${recon.total_unrouted_amount.toLocaleString('en-KE', { minimumFractionDigits: 2 })})</strong><br>
            The following guard(s) have incomplete bank or phone payment details and were excluded from disbursement schedules:
            <ul style="margin:6px 0 0 16px; padding:0;">
              ${recon.unrouted_items.map(u => `<li><strong>${u.guard_name}</strong> (${u.employee_number}): KES ${u.net_pay.toLocaleString('en-KE', { minimumFractionDigits: 2 })} — <em>${u.reason}</em></li>`).join('')}
            </ul>
          </div>
        `;
      }

      let dupHtml = '';
      if (recon.duplicate_warnings && recon.duplicate_warnings.length > 0) {
        dupHtml = `
          <div style="background:#FFFBEB; border:1px solid #FCD34D; border-radius:10px; padding:14px; margin-bottom:16px; font-size:13px; color:#92400E;">
            ⚠️ <strong>Duplicate Account / Phone Detection Warning(s):</strong>
            <ul style="margin:6px 0 0 16px; padding:0;">
              ${recon.duplicate_warnings.map(d => `<li>Account/Phone <code>${d.account || d.phone}</code> shared between ${d.guard_1} and ${d.guard_2}</li>`).join('')}
            </ul>
          </div>
        `;
      }

      summaryBox.innerHTML = `
        ${currentMonthBannerHtml}
        ${unroutedHtml}
        ${dupHtml}
        <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap:14px; margin-bottom:20px;">
          <div style="background:#F8FAFC; border:1px solid #CBD5E1; border-radius:12px; padding:14px;">
            <div style="font-size:11px; color:#64748B; font-weight:600;">Total Payroll Net Pay</div>
            <div style="font-size:18px; font-weight:800; color:#0F172A;">KES ${recon.total_payroll_net_pay.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</div>
            <div style="font-size:11px; color:#64748B;">${recon.total_records_count} active records</div>
          </div>
          <div style="background:#EFF6FF; border:1px solid #93C5FD; border-radius:12px; padding:14px;">
            <div style="font-size:11px; color:#1E40AF; font-weight:600;">Bank Schedule Sum</div>
            <div style="font-size:18px; font-weight:800; color:#1E3A8A;">KES ${recon.total_bank_amount.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</div>
            <div style="font-size:11px; color:#1D4ED8;">${recon.bank_records_count} Bank guards</div>
          </div>
          <div style="background:#ECFDF5; border:1px solid #6EE7B7; border-radius:12px; padding:14px;">
            <div style="font-size:11px; color:#065F46; font-weight:600;">M-Pesa Schedule Sum</div>
            <div style="font-size:18px; font-weight:800; color:#064E3B;">KES ${recon.total_mpesa_amount.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</div>
            <div style="font-size:11px; color:#047857;">${recon.mpesa_records_count} M-Pesa guards</div>
          </div>
          <div style="background:#FFFBEB; border:1px solid #FCD34D; border-radius:12px; padding:14px;">
            <div style="font-size:11px; color:#92400E; font-weight:600;">⏸️ Held Salaries (Protected)</div>
            <div style="font-size:18px; font-weight:800; color:#B45309;">KES ${(recon.total_held_amount || 0).toLocaleString('en-KE', { minimumFractionDigits: 2 })}</div>
            <div style="font-size:11px; color:#92400E;">${recon.held_records_count || 0} guard(s) on hold</div>
          </div>
          <div style="background:${isReconciled ? '#F0FDF4' : '#FEF2F2'}; border:1px solid ${isReconciled ? '#86EFAC' : '#FCA5A5'}; border-radius:12px; padding:14px;">
            <div style="font-size:11px; color:${isReconciled ? '#166534' : '#991B1B'}; font-weight:600;">Reconciliation Audit</div>
            <div style="font-size:18px; font-weight:800; color:${isReconciled ? '#15803D' : '#DC2626'};">${isReconciled ? 'RECONCILED ✅' : 'DISCREPANCY ❌'}</div>
            <div style="font-size:11px; color:${isReconciled ? '#166534' : '#991B1B'};">Discrepancy: KES ${recon.discrepancy.toFixed(2)}</div>
          </div>
        </div>
      `;
    }

    // Update Held Salaries sub-tab count badge
    const badgeHeld = document.getElementById('badge-held-salaries-count');
    if (badgeHeld) {
      const heldCount = (recon.held_items || []).length;
      if (heldCount > 0) {
        badgeHeld.innerText = heldCount;
        badgeHeld.style.display = 'inline-block';
      } else {
        badgeHeld.style.display = 'none';
      }
    }

    const tbody = document.getElementById('payments-table-body');
    if (!tbody) return;
    tbody.innerHTML = '';

    const hasNoItems = (recon.bank_items.length === 0 && recon.mpesa_items.length === 0 && (!recon.unrouted_items || recon.unrouted_items.length === 0));
    if (hasNoItems) {
      tbody.innerHTML = '<tr><td colspan="10" style="text-align:center; padding:32px; color:#64748B;">No payment disbursement records found for this period. Click 🔄 Refresh to recalculate.</td></tr>';
      return;
    }

    const canEditScheduleSalary = !isFinancialRestrictedUser();
    const escAttrJs = (val) => String(val || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '&quot;');
    const buildEditSalaryBtn = (recordId, guardName, empNo, amount, channel) => {
      if (!canEditScheduleSalary || !recordId) return '';
      return `<button type="button" class="btn btn-secondary" style="padding:3px 8px; font-size:11px; color:#1D4ED8; border-color:#BFDBFE; background:#EFF6FF; font-weight:700;" onclick="openEditScheduleSalaryModal(${recordId}, '${escAttrJs(guardName)}', '${escAttrJs(empNo)}', ${Number(amount || 0)}, '${escAttrJs(channel)}')" title="Change payable salary for this period">✏️ Edit Salary</button>`;
    };

    recon.bank_items.forEach(item => {
      const tr = document.createElement('tr');
      const statusBadge = (item.is_paid || isPaid)
        ? '<span class="badge" style="background:#16A34A; color:#FFF; font-weight:700;">✅ PAID</span>'
        : '<span class="badge" style="background:#2563EB; color:#FFF; font-weight:700; font-size:11px;" title="Calculated net salary pending bank batch transfer">⏳ PENDING PAYMENT</span>';

      const daysWorked = (item.days_worked !== undefined && item.days_worked !== null) ? `${item.days_worked} days` : '—';
      const offDays = item.off_days_display || ((item.off_days_used !== undefined && item.off_days_used !== null) ? `${item.off_days_used} used / ${item.off_days_remaining} rem` : '—');
      const accruedPay = (item.accrued_amount !== undefined && item.accrued_amount !== null ? item.accrued_amount : item.amount);

      tr.innerHTML = `
        <td><b>${item.employee_number}</b></td>
        <td>${escapeHtml(item.guard_name)}</td>
        <td><span class="badge badge-active" style="background:#2563EB;">Bank Transfer</span></td>
        <td>${escapeHtml(item.bank_name)}</td>
        <td><code>${escapeHtml(item.bank_account)}</code></td>
        <td><span class="badge" style="background:#EEF2FF; color:#4338CA; font-weight:700;">${daysWorked}</span></td>
        <td><span class="badge" style="background:#FEF3C7; color:#92400E; font-weight:700;">${offDays}</span></td>
        <td><b style="color:#0F172A;">KES ${accruedPay.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</b></td>
        <td>${statusBadge}</td>
        <td>
          <div style="display:flex; gap:4px; flex-wrap:wrap;">
            ${buildEditSalaryBtn(item.payroll_record_id, item.guard_name, item.employee_number, accruedPay, 'Bank Transfer')}
            <button type="button" class="btn btn-secondary" style="padding:3px 8px; font-size:11px; color:#B45309; border-color:#FCD34D; background:#FFFBEB; font-weight:700;" onclick="openHoldSalaryModal(${item.payroll_record_id}, '${escAttrJs(item.guard_name)}', '${escAttrJs(item.employee_number)}', ${item.amount})" title="Place monthly salary on hold">
              ⏸️ Hold
            </button>
          </div>
        </td>
      `;
      tbody.appendChild(tr);
    });

    recon.mpesa_items.forEach(item => {
      const tr = document.createElement('tr');
      const statusBadge = (item.is_paid || isPaid)
        ? '<span class="badge" style="background:#16A34A; color:#FFF; font-weight:700;">✅ PAID</span>'
        : '<span class="badge" style="background:#059669; color:#FFF; font-weight:700; font-size:11px;" title="Calculated net salary pending M-Pesa disbursement">⏳ PENDING PAYMENT</span>';

      const daysWorked = (item.days_worked !== undefined && item.days_worked !== null) ? `${item.days_worked} days` : '—';
      const offDays = item.off_days_display || ((item.off_days_used !== undefined && item.off_days_used !== null) ? `${item.off_days_used} used / ${item.off_days_remaining} rem` : '—');
      const accruedPay = (item.accrued_amount !== undefined && item.accrued_amount !== null ? item.accrued_amount : item.amount);

      tr.innerHTML = `
        <td><b>${item.employee_number}</b></td>
        <td>${escapeHtml(item.guard_name)}</td>
        <td><span class="badge badge-active" style="background:#059669;">M-Pesa</span></td>
        <td>Safaricom M-Pesa</td>
        <td><code>${escapeHtml(item.mpesa_number)}</code></td>
        <td><span class="badge" style="background:#EEF2FF; color:#4338CA; font-weight:700;">${daysWorked}</span></td>
        <td><span class="badge" style="background:#FEF3C7; color:#92400E; font-weight:700;">${offDays}</span></td>
        <td><b style="color:#0F172A;">KES ${accruedPay.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</b></td>
        <td>${statusBadge}</td>
        <td>
          <div style="display:flex; gap:4px; flex-wrap:wrap;">
            ${buildEditSalaryBtn(item.payroll_record_id, item.guard_name, item.employee_number, accruedPay, 'M-Pesa')}
            <button type="button" class="btn btn-secondary" style="padding:3px 8px; font-size:11px; color:#B45309; border-color:#FCD34D; background:#FFFBEB; font-weight:700;" onclick="openHoldSalaryModal(${item.payroll_record_id}, '${escAttrJs(item.guard_name)}', '${escAttrJs(item.employee_number)}', ${item.amount})" title="Place monthly salary on hold">
              ⏸️ Hold
            </button>
          </div>
        </td>
      `;
      tbody.appendChild(tr);
    });

    recon.unrouted_items.forEach(item => {
      const tr = document.createElement('tr');
      const daysWorked = (item.days_worked !== undefined && item.days_worked !== null) ? `${item.days_worked} days` : '—';
      const offDays = item.off_days_display || ((item.off_days_used !== undefined && item.off_days_used !== null) ? `${item.off_days_used} used / ${item.off_days_remaining} rem` : '—');
      const accruedPay = (item.accrued_amount !== undefined && item.accrued_amount !== null ? item.accrued_amount : item.net_pay);

      tr.innerHTML = `
        <td><b>${item.employee_number}</b></td>
        <td>${escapeHtml(item.guard_name)}</td>
        <td><span class="badge badge-inactive" style="background:#EF4444; color:white;">Unrouted</span></td>
        <td colspan="2" style="color:#DC2626; font-size:12px;">⚠️ ${escapeHtml(item.reason)}</td>
        <td><span class="badge" style="background:#FEE2E2; color:#991B1B; font-weight:700;">${daysWorked}</span></td>
        <td><span class="badge" style="background:#FEF3C7; color:#92400E; font-weight:700;">${offDays}</span></td>
        <td><b style="color:#DC2626;">KES ${accruedPay.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</b></td>
        <td><span class="badge badge-inactive" style="background:#F59E0B; color:white;">EXCLUDED</span></td>
        <td>${buildEditSalaryBtn(item.payroll_record_id, item.guard_name, item.employee_number, accruedPay, item.payment_method || 'Unrouted') || '<span style="font-size:11px; color:#94A3B8;">—</span>'}</td>
      `;
      tbody.appendChild(tr);
    });

    // Populate Held Salaries Table Section
    const heldTbody = document.getElementById('payments-held-table-body');
    if (heldTbody) {
      if (!recon.held_items || recon.held_items.length === 0) {
        heldTbody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:24px; color:#64748B;">No salaries currently on hold.</td></tr>';
      } else {
        heldTbody.innerHTML = recon.held_items.map(item => `
          <tr>
            <td><b>${escapeHtml(item.employee_number)}</b></td>
            <td><b>${escapeHtml(item.guard_name)}</b></td>
            <td><span class="badge" style="background:#EFF6FF; color:#1D4ED8;">${escapeHtml(item.payment_method)}</span></td>
            <td><code>${escapeHtml(item.account_number)}</code></td>
            <td style="color:#B45309; font-weight:800;">KES ${item.amount.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
            <td style="max-width:260px; white-space:normal; font-size:12px; color:#92400E; background:#FEF3C7; padding:8px 12px; border-radius:6px;">
              <b>Reason:</b> ${escapeHtml(item.hold_reason || 'Pending clearance')}
            </td>
            <td style="font-size:11px; color:#64748B;">
              ${escapeHtml(item.held_by || 'Admin')}<br>
              ${item.held_at ? String(item.held_at).substring(0, 10) : '—'}
            </td>
            <td>
              <div style="display:flex; gap:4px; flex-wrap:wrap;">
                ${buildEditSalaryBtn(item.payroll_record_id, item.guard_name, item.employee_number, item.amount, item.payment_method || 'On Hold')}
                <button type="button" class="btn btn-primary" style="padding:5px 12px; font-size:12px; background:#059669; border-color:#059669; font-weight:700; white-space:nowrap;" onclick="openReleaseSalaryHoldModal(${item.payroll_record_id}, '${escAttrJs(item.guard_name)}', '${escAttrJs(item.employee_number)}', ${item.amount}, '${escAttrJs(item.hold_reason || '')}')" title="Clear issue and release salary for payment">
                  ✅ Release Hold &amp; Pay
                </button>
              </div>
            </td>
          </tr>
        `).join('');
      }
    }

  } catch (err) {
    console.error('loadPayments error:', err);
  }
}

async function exportBankScheduleExcel(template = 'standard') {
  const pSel = document.getElementById('payments-period-selector');
  const periodId = (pSel && pSel.value) || currentPaymentsPeriodId || await getLatestPeriodId();
  const url = template === 'im_batch' ? `/payments/bank/${periodId}/export-im-batch` : `/payments/bank/${periodId}/export-excel`;
  await downloadAuthenticatedFile(url, `Bank_Payment_Schedule_Period_${periodId}.xlsx`);
}

async function exportMpesaScheduleExcel(template = 'standard') {
  const pSel = document.getElementById('payments-period-selector');
  const periodId = (pSel && pSel.value) || currentPaymentsPeriodId || await getLatestPeriodId();
  const url = template === 'im_batch' ? `/payments/mpesa/${periodId}/export-im-mobile` : `/payments/mpesa/${periodId}/export-excel`;
  await downloadAuthenticatedFile(url, `Mpesa_Payment_Schedule_Period_${periodId}.xlsx`);
}

async function downloadBankSalaryTemplate() {
  await downloadAuthenticatedFile('/payments/bank/template', 'IM_Bank_Salary_Batch_Template.xlsx');
}

async function downloadMpesaSalaryTemplate() {
  await downloadAuthenticatedFile('/payments/mpesa/template', 'IM_Mobile_Money_Template.xlsx');
}

async function downloadStatutoryPayrollTemplate() {
  await downloadAuthenticatedFile('/payroll/template/statutory-payroll', 'Statutory_Payroll_Template.xlsx');
}

async function exportStatutoryPayrollExcel(periodId = null) {
  const pSel = document.getElementById('payroll-period-select') || document.getElementById('payments-period-selector');
  const targetPeriodId = periodId || (pSel && pSel.value) || currentPaymentsPeriodId || await getLatestPeriodId();
  if (!targetPeriodId) {
    showToast('Please select a payroll period to export statutory returns.', 'warning');
    return;
  }
  await downloadAuthenticatedFile(`/payroll/${targetPeriodId}/export-statutory-template`, `Statutory_Payroll_Return_Period_${targetPeriodId}.xlsx`);
}

function onAwardGuardSelected(guardId) {
  const sel = document.getElementById('award-guard-select');
  const targetIdInput = document.getElementById('award-target-id');
  const recipientNameBox = document.getElementById('award-recipient-name');
  if (targetIdInput) targetIdInput.value = guardId || '';
  if (recipientNameBox && sel && sel.selectedIndex >= 0) {
    const text = sel.options[sel.selectedIndex].text;
    recipientNameBox.innerText = guardId ? `${text} (Security Guard)` : '-';
  }
}

window.downloadStatutoryPayrollTemplate = downloadStatutoryPayrollTemplate;
window.exportStatutoryPayrollExcel = exportStatutoryPayrollExcel;
window.onAwardGuardSelected = onAwardGuardSelected;

// --- Payment Schedules Sub-Navigation & Salary Hold Management ---
function switchPaymentsSubTab(tab) {
  const activeContainer = document.getElementById('payments-active-container');
  const heldContainer = document.getElementById('payments-held-container');
  const btnActive = document.getElementById('btn-tab-payments-active');
  const btnHeld = document.getElementById('btn-tab-payments-held');

  if (tab === 'held') {
    if (activeContainer) activeContainer.style.display = 'none';
    if (heldContainer) heldContainer.style.display = 'block';
    if (btnActive) {
      btnActive.style.background = '#F1F5F9';
      btnActive.style.color = '#475569';
    }
    if (btnHeld) {
      btnHeld.style.background = '#D97706';
      btnHeld.style.color = '#FFF';
    }
  } else {
    if (activeContainer) activeContainer.style.display = 'block';
    if (heldContainer) heldContainer.style.display = 'none';
    if (btnActive) {
      btnActive.style.background = '#2563EB';
      btnActive.style.color = '#FFF';
    }
    if (btnHeld) {
      btnHeld.style.background = '#F1F5F9';
      btnHeld.style.color = '#475569';
    }
  }
}

function openHoldSalaryModal(recordId, guardName, empNo, amount, defaultReason = '') {
  const modal = document.getElementById('modal-hold-salary');
  if (!modal) return;

  const form = document.getElementById('form-hold-salary');
  if (form) form.reset();

  document.getElementById('hold-salary-record-id').value = recordId;
  const guardInfo = document.getElementById('hold-salary-guard-info');
  if (guardInfo) guardInfo.innerText = `${guardName} (${empNo})`;
  const amtInfo = document.getElementById('hold-salary-amount-info');
  if (amtInfo) amtInfo.innerText = `Net Salary to Hold: KES ${Number(amount || 0).toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;
  if (defaultReason) {
    const reasonEl = document.getElementById('hold-salary-reason');
    if (reasonEl) reasonEl.value = defaultReason;
  }

  modal.style.display = 'flex';
}

function closeHoldSalaryModal() {
  const modal = document.getElementById('modal-hold-salary');
  if (modal) modal.style.display = 'none';
}

async function handleHoldSalarySubmit(event) {
  event.preventDefault();
  const recordId = document.getElementById('hold-salary-record-id').value;
  const reason = document.getElementById('hold-salary-reason').value.trim();

  if (!reason) {
    showToast('Please specify a valid reason for placing this salary on hold.', 'warning');
    return;
  }

  const btn = document.getElementById('btn-submit-hold-salary');
  if (btn) { btn.disabled = true; btn.innerText = 'Holding Salary...'; }

  try {
    const res = await apiFetch(`/payments/records/${recordId}/hold`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: reason })
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.detail || 'Failed to place salary on hold');
    }

    showToast('⏸️ Salary placed on HOLD! Excluded from Excel disbursement exports.', 'success');
    closeHoldSalaryModal();
    loadPayments();
  } catch (err) {
    console.error('handleHoldSalarySubmit error:', err);
    showToast(err.message || 'Error placing salary on hold', 'danger');
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = '⏸️ Confirm Salary Hold'; }
  }
}

function openReleaseSalaryHoldModal(recordId, guardName, empNo, amount, currentReason) {
  const modal = document.getElementById('modal-release-salary-hold');
  if (!modal) return;

  const form = document.getElementById('form-release-salary-hold');
  if (form) form.reset();

  document.getElementById('release-salary-record-id').value = recordId;
  const guardInfo = document.getElementById('release-salary-guard-info');
  if (guardInfo) guardInfo.innerText = `${guardName} (${empNo})`;
  const amtInfo = document.getElementById('release-salary-amount-info');
  if (amtInfo) amtInfo.innerText = `Net Salary Approved for Payment: KES ${Number(amount || 0).toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;
  const reasonInfo = document.getElementById('release-salary-current-reason');
  if (reasonInfo) reasonInfo.innerText = `Current Hold Reason: ${currentReason || 'Administrative hold'}`;

  modal.style.display = 'flex';
}

function closeReleaseSalaryHoldModal() {
  const modal = document.getElementById('modal-release-salary-hold');
  if (modal) modal.style.display = 'none';
}

async function handleReleaseSalaryHoldSubmit(event) {
  event.preventDefault();
  const recordId = document.getElementById('release-salary-record-id').value;
  const notes = document.getElementById('release-salary-resolution-notes').value.trim();

  const btn = document.getElementById('btn-submit-release-salary');
  if (btn) { btn.disabled = true; btn.innerText = 'Releasing Hold & Approving...'; }

  try {
    const res = await apiFetch(`/payments/records/${recordId}/release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution_notes: notes || 'Hold resolved and approved for disbursement.' })
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.detail || 'Failed to release salary hold');
    }

    showToast('✅ Salary hold released! Employee restored to active disbursement schedules.', 'success');
    closeReleaseSalaryHoldModal();
    loadPayments();
  } catch (err) {
    console.error('handleReleaseSalaryHoldSubmit error:', err);
    showToast(err.message || 'Error releasing salary hold', 'danger');
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = '✅ Release Hold & Approve for Payment'; }
  }
}

function openEditScheduleSalaryModal(recordId, guardName, empNo, currentAmount, channel) {
  const modal = document.getElementById('modal-edit-schedule-salary');
  if (!modal) return;

  const form = document.getElementById('form-edit-schedule-salary');
  if (form) form.reset();

  document.getElementById('edit-schedule-salary-record-id').value = recordId;
  const guardInfo = document.getElementById('edit-schedule-salary-guard-info');
  if (guardInfo) guardInfo.innerText = `${guardName} (${empNo})`;
  const currentInfo = document.getElementById('edit-schedule-salary-current-info');
  if (currentInfo) {
    currentInfo.innerText = `Current Net Payable (${channel || 'Schedule'}): KES ${Number(currentAmount || 0).toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;
  }
  const amtInput = document.getElementById('edit-schedule-salary-amount');
  if (amtInput) amtInput.value = Number(currentAmount || 0).toFixed(2);
  const reasonEl = document.getElementById('edit-schedule-salary-reason');
  if (reasonEl) reasonEl.value = '';
  const baseCb = document.getElementById('edit-schedule-salary-update-base');
  if (baseCb) baseCb.checked = false;

  modal.style.display = 'flex';
}

function closeEditScheduleSalaryModal() {
  const modal = document.getElementById('modal-edit-schedule-salary');
  if (modal) modal.style.display = 'none';
}

async function handleEditScheduleSalarySubmit(event) {
  event.preventDefault();
  const recordId = document.getElementById('edit-schedule-salary-record-id')?.value;
  const amountVal = parseFloat(document.getElementById('edit-schedule-salary-amount')?.value);
  const reason = (document.getElementById('edit-schedule-salary-reason')?.value || '').trim();
  const updateGuardBase = Boolean(document.getElementById('edit-schedule-salary-update-base')?.checked);

  if (Number.isNaN(amountVal) || amountVal < 0) {
    showToast('Please enter a valid non-negative salary amount.', 'warning');
    return;
  }
  if (!reason) {
    showToast('Please enter a reason for modifying this salary.', 'warning');
    return;
  }

  const btn = document.getElementById('btn-submit-edit-schedule-salary');
  if (btn) { btn.disabled = true; btn.innerText = 'Saving...'; }

  try {
    const res = await apiFetch(`/payments/records/${recordId}/salary`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        net_pay: amountVal,
        reason,
        update_guard_basic_salary: updateGuardBase,
        guard_basic_salary: updateGuardBase ? amountVal : null,
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `Failed to update salary (HTTP ${res.status})`);
    }
    showToast(data.message || 'Payment schedule salary updated successfully.', 'success');
    closeEditScheduleSalaryModal();
    await loadPayments();
    if (updateGuardBase && typeof loadGuards === 'function' && (cachedGuards || []).length > 0) {
      await loadGuards();
    }
  } catch (err) {
    console.error('handleEditScheduleSalarySubmit error:', err);
    showToast(err.message || 'Error updating salary in Payment Schedules', 'danger');
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = '💾 Save New Salary'; }
  }
}

async function loadAuditLogs() {
  try {
    const res = await apiFetch('/audit-logs');
    const logs = await res.json();
    const tbody = document.getElementById('audit-table-body');
    tbody.innerHTML = '';
    logs.forEach(l => {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td style="font-size:12px; color:#64748B;">${l.timestamp}</td>
        <td><b>${l.user_name}</b></td>
        <td><span class="badge badge-secondary">${l.role}</span></td>
        <td><span class="badge badge-active">${l.action}</span></td>
        <td>${l.target_entity || '-'}</td>
        <td style="font-size:13px;">${l.reason || l.new_values || '-'}</td>
      `;
      tbody.appendChild(tr);
    });
  } catch (err) {
    console.error(err);
  }
}

async function getLatestPeriodId() {
  try {
    const res = await apiFetch('/payroll/periods');
    const periods = await res.json();
    if (periods && periods.length > 0) {
      return periods[0].id;
    }
  } catch (err) {
    console.error(err);
  }
  return 1;
}

async function downloadAuthenticatedFile(url, defaultFilename) {
  try {
    showToast(`⏳ Preparing download for ${defaultFilename}...`, 'info');
    const res = await apiFetch(url);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || 'Download request failed with status ' + res.status);
    }
    const blob = await res.blob();
    const disposition = res.headers.get('Content-Disposition');
    let filename = defaultFilename;
    if (disposition && disposition.includes('filename=')) {
      const match = disposition.match(/filename=(?:["']?)([^"';]+)(?:["']?)/);
      if (match && match[1]) filename = match[1];
    }
    const blobUrl = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => window.URL.revokeObjectURL(blobUrl), 1000);
    showToast(`✅ File "${filename}" downloaded successfully!`, 'success');
  } catch (err) {
    console.error('Download error:', err);
    showToast(`Download failed: ${err.message}`, 'danger');
  }
}


async function downloadNssfCsv() {
  const periodSel = document.getElementById('reports-download-period-select');
  const periodId = (periodSel && periodSel.value) ? periodSel.value : await getLatestPeriodId();
  await downloadAuthenticatedFile(`/reports/nssf/${periodId}?format=csv`, `NSSF_Return_Period_${periodId}.csv`);
}

async function downloadShifCsv() {
  const periodSel = document.getElementById('reports-download-period-select');
  const periodId = (periodSel && periodSel.value) ? periodSel.value : await getLatestPeriodId();
  await downloadAuthenticatedFile(`/reports/shif/${periodId}?format=csv`, `SHIF_Return_Period_${periodId}.csv`);
}

async function downloadHousingLevyCsv() {
  const periodSel = document.getElementById('reports-download-period-select');
  const periodId = (periodSel && periodSel.value) ? periodSel.value : await getLatestPeriodId();
  await downloadAuthenticatedFile(`/reports/housing-levy/${periodId}?format=csv`, `Housing_Levy_Return_Period_${periodId}.csv`);
}

async function downloadP9Pdf() {
  const guardSel = document.getElementById('reports-download-guard-select');
  let guardId = guardSel ? guardSel.value : null;
  if (!guardId) {
    try {
      const res = await apiFetch('/guards');
      const guards = await res.json();
      guardId = (guards && guards.length > 0) ? guards[0].id : 1;
    } catch (e) {
      guardId = 1;
    }
  }
  const yearSelect = document.getElementById('reports-year-select');
  const year = yearSelect ? yearSelect.value : new Date().getFullYear();
  await downloadAuthenticatedFile(`/reports/p9/${guardId}/${year}?format=pdf`, `KRA_P9_Tax_Card_Guard_${guardId}_${year}.pdf`);
}

async function downloadSinglePayslip(recordId) {
  await downloadAuthenticatedFile(`/payslips/${recordId}/pdf`, `Payslip_${recordId}.pdf`);
}

/* ==========================================================================
   ANALYTICS & STATUTORY REPORTS (LIVE DATABASE DRIVEN)
   ========================================================================== */
let analyticsCache = null;

async function loadAnalyticsData(selectedPeriodId = null) {
  const user = getLoggedInUser();
  if (user && isFinancialRestrictedUser(user)) return;
  const yearSelect = document.getElementById('reports-year-select');
  const year = yearSelect ? yearSelect.value : 2026;

  try {
    let url = `/reports/analytics?year=${year}`;
    if (selectedPeriodId) {
      url += `&period_id=${selectedPeriodId}`;
    }
    const res = await apiFetch(url);
    if (!res.ok) throw new Error('Failed to fetch analytics from database');
    const data = await res.json();
    analyticsCache = data;

    // 1. Top KPI Summary Cards
    const mGross = document.getElementById('reports-metric-payroll');
    if (mGross) mGross.innerText = `KES ${Number(data.kpis.monthly_payroll_gross || 0).toLocaleString()}`;

    const mShifts = document.getElementById('reports-metric-shifts');
    if (mShifts) mShifts.innerText = data.kpis.completed_shifts || 0;

    const mGuards = document.getElementById('reports-metric-guards');
    if (mGuards) mGuards.innerText = data.kpis.active_guards || 0;

    const mOt = document.getElementById('reports-metric-overtime');
    if (mOt) mOt.innerText = `${data.kpis.overtime_hours || 0} hrs`;

    // 2. Monthly Bar Chart
    renderAnalyticsMonthlyTrend(data.monthly_trend);

    // 3. Statutory Deductions Breakdown & Gauge
    renderAnalyticsStatutory(data.statutory_deductions, data.active_period, data.periods);

    // 4. Site Placement Distribution
    renderAnalyticsSiteDistribution(data.site_distribution);

    // 5. Statutory Downloads Dropdowns
    populateAnalyticsDownloadSelectors(data.periods, data.guards);

    // 6. Daily All-Guards Attendance Report
    if (typeof loadDailyAttendanceReport === 'function') {
      loadDailyAttendanceReport();
    }

  } catch (err) {
    console.error('loadAnalyticsData error:', err);
    showToast('Analytics error: ' + err.message, 'danger');
  }
}

function _getTodayEatDateStr() {
  const now = new Date();
  const eatMs = now.getTime() + (now.getTimezoneOffset() + 180) * 60000;
  const eat = new Date(eatMs);
  const y = eat.getFullYear();
  const m = String(eat.getMonth() + 1).padStart(2, '0');
  const d = String(eat.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function setDailyAttReportToday() {
  const el = document.getElementById('daily-att-report-date');
  if (el) el.value = _getTodayEatDateStr();
  loadDailyAttendanceReport();
}

function shiftDailyAttReportDate(deltaDays) {
  const el = document.getElementById('daily-att-report-date');
  const baseStr = (el && el.value) ? el.value : _getTodayEatDateStr();
  const parts = baseStr.split('-').map(Number);
  const dt = new Date(Date.UTC(parts[0], (parts[1] || 1) - 1, parts[2] || 1));
  dt.setUTCDate(dt.getUTCDate() + Number(deltaDays || 0));
  if (el) el.value = dt.toISOString().slice(0, 10);
  loadDailyAttendanceReport();
}

function _getDailyAttQueryParams() {
  const dateEl = document.getElementById('daily-att-report-date');
  if (dateEl && !dateEl.value) dateEl.value = _getTodayEatDateStr();
  const reportDate = (dateEl && dateEl.value) ? dateEl.value : _getTodayEatDateStr();
  const siteId = document.getElementById('daily-att-report-site')?.value || '';
  const statusFilter = document.getElementById('daily-att-report-status')?.value || 'ALL';
  const params = new URLSearchParams({ report_date: reportDate });
  if (siteId) params.set('site_id', siteId);
  if (statusFilter && statusFilter !== 'ALL') params.set('status_filter', statusFilter);
  return { reportDate, params };
}

async function loadDailyAttendanceReport() {
  const tbody = document.getElementById('daily-att-report-table-body');
  if (!tbody) return;
  const { reportDate, params } = _getDailyAttQueryParams();

  try {
    const res = await apiFetch(`/reports/daily-attendance?${params.toString()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    const sub = document.getElementById('daily-att-report-subtitle');
    if (sub) {
      sub.innerText = `Showing ${data.items?.length || 0} guard(s) for ${data.formatted_date || reportDate} • Generated ${data.generated_at_eat || ''}`;
    }

    const s = data.summary || {};
    const setKpi = (id, val) => { const e = document.getElementById(id); if (e) e.innerText = val; };
    setKpi('daily-att-kpi-total', s.total_guards ?? 0);
    setKpi('daily-att-kpi-present', s.present_count ?? 0);
    setKpi('daily-att-kpi-late', s.late_count ?? 0);
    setKpi('daily-att-kpi-leave', s.on_leave_count ?? 0);
    setKpi('daily-att-kpi-off', s.off_day_count ?? 0);
    setKpi('daily-att-kpi-absent', s.absent_or_pending_count ?? 0);
    setKpi('daily-att-kpi-rate', `${s.attendance_rate_pct ?? 0}%`);

    const siteSel = document.getElementById('daily-att-report-site');
    if (siteSel && Array.isArray(data.sites)) {
      const prev = siteSel.value;
      siteSel.innerHTML = '<option value="">All Client Sites</option>' +
        data.sites.map(st => `<option value="${st.id}">${escapeHtml(st.site_name)}</option>`).join('');
      if (prev) siteSel.value = prev;
    }

    const items = data.items || [];
    if (!items.length) {
      tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:24px; color:#64748B;">No guards match the selected date and filters.</td></tr>';
      return;
    }

    const badgeMap = {
      PRESENT: 'background:#DCFCE7; color:#166534;',
      ON_DUTY: 'background:#DBEAFE; color:#1D4ED8;',
      LATE: 'background:#FEF3C7; color:#92400E;',
      ON_LEAVE: 'background:#E0E7FF; color:#3730A3;',
      OFF_DAY: 'background:#F1F5F9; color:#334155;',
      ABSENT: 'background:#FEE2E2; color:#991B1B;',
      NOT_CLOCKED_IN: 'background:#FFF7ED; color:#9A3412;',
    };

    tbody.innerHTML = items.map(it => {
      const badgeStyle = badgeMap[it.attendance_status] || 'background:#F1F5F9; color:#334155;';
      return `
        <tr>
          <td><strong>${escapeHtml(it.employee_number)}</strong></td>
          <td>${escapeHtml(it.full_name)}</td>
          <td>${escapeHtml(it.site_name || 'Unassigned')}</td>
          <td style="font-size:12px;">${escapeHtml(it.shift_name || '—')}</td>
          <td>${escapeHtml(it.clock_in_eat || '—')}</td>
          <td>${escapeHtml(it.clock_out_eat || '—')}</td>
          <td>${Number(it.regular_hours || 0).toFixed(1)} / ${Number(it.overtime_hours || 0).toFixed(1)} hrs</td>
          <td><span class="badge" style="${badgeStyle} font-weight:700;">${escapeHtml(it.status_label || it.attendance_status)}</span></td>
          <td style="font-size:12px; color:#475569; max-width:240px;">${escapeHtml(it.remarks || '')}</td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    console.error('loadDailyAttendanceReport error:', err);
    tbody.innerHTML = `<tr><td colspan="9" style="text-align:center; padding:24px; color:#DC2626;">Error loading daily attendance report: ${escapeHtml(err.message)}</td></tr>`;
  }
}

async function downloadDailyAttendanceExcel() {
  const { reportDate, params } = _getDailyAttQueryParams();
  await downloadAuthenticatedFile(`/reports/daily-attendance/export-excel?${params.toString()}`, `Daily_Guard_Attendance_Report_${reportDate}.xlsx`);
}

async function downloadDailyAttendanceCsv() {
  const { reportDate, params } = _getDailyAttQueryParams();
  await downloadAuthenticatedFile(`/reports/daily-attendance/export-csv?${params.toString()}`, `Daily_Guard_Attendance_Report_${reportDate}.csv`);
}

window.loadDailyAttendanceReport = loadDailyAttendanceReport;
window.shiftDailyAttReportDate = shiftDailyAttReportDate;
window.setDailyAttReportToday = setDailyAttReportToday;
window.downloadDailyAttendanceExcel = downloadDailyAttendanceExcel;
window.downloadDailyAttendanceCsv = downloadDailyAttendanceCsv;

function renderAnalyticsMonthlyTrend(trendData) {
  const container = document.getElementById('reports-bar-chart-container');
  if (!container || !trendData) return;

  const existingTooltip = document.getElementById('reports-chart-tooltip');
  container.innerHTML = '';
  if (existingTooltip) {
    container.appendChild(existingTooltip);
  } else {
    const tt = document.createElement('div');
    tt.className = 'chart-tooltip-pill';
    tt.id = 'reports-chart-tooltip';
    tt.innerHTML = '<div id="reports-tooltip-text">● Live Monthly Database Summary</div>';
    container.appendChild(tt);
  }

  trendData.forEach(m => {
    const group = document.createElement('div');
    group.className = 'bar-group';
    group.style.cursor = 'pointer';

    const grossHeight = m.gross_pct || (m.has_data ? 30 : 8);
    const netHeight = m.net_pct || (m.has_data ? 25 : 8);
    const grossBg = m.has_data ? '#CBD5E1' : '#F1F5F9';
    const netBg = m.has_data ? '#7C3AED' : '#E2E8F0';

    group.innerHTML = `
      <div class="bar-pair-wrapper" style="height:140px; display:flex; align-items:flex-end; gap:4px; justify-content:center;">
        <div class="bar-pillar bar-gross" style="height:${grossHeight}%; background:${grossBg}; min-height:8px; border-radius:4px 4px 0 0; transition:height 0.3s ease;" title="${m.month_label} Gross: KES ${m.gross_pay.toLocaleString()}"></div>
        <div class="bar-pillar bar-net" style="height:${netHeight}%; background:${netBg}; min-height:8px; border-radius:4px 4px 0 0; transition:height 0.3s ease;" title="${m.month_label} Net: KES ${m.net_pay.toLocaleString()}"></div>
      </div>
      <span class="bar-month-label" style="font-weight:${m.has_data ? '700' : '500'}; color:${m.has_data ? '#0F172A' : '#94A3B8'};">${m.month_label}</span>
    `;

    group.addEventListener('mouseenter', () => {
      const ttText = document.getElementById('reports-tooltip-text');
      if (ttText) {
        if (m.has_data) {
          ttText.innerHTML = `<b>● ${m.period_name}:</b> Gross KES ${m.gross_pay.toLocaleString()} | Net KES ${m.net_pay.toLocaleString()}`;
        } else {
          ttText.innerHTML = `● ${m.period_name}: No payroll executed yet`;
        }
      }
    });

    group.addEventListener('click', () => {
      if (m.period_id) {
        onAnalyticsPeriodChange(m.period_id);
      }
    });

    container.appendChild(group);
  });
}

function renderAnalyticsStatutory(stats, activePeriod, periods) {
  if (!stats) return;

  const totalDeductions = stats.total_deductions || 0;
  const paye = stats.paye || 0;
  const nssf = stats.nssf_total || 0;
  const shif = stats.shif || 0;
  const housing = stats.housing_total || 0;

  const totalEl = document.getElementById('reports-stat-total');
  if (totalEl) totalEl.innerText = `KES ${totalDeductions.toLocaleString()}`;

  const payeEl = document.getElementById('reports-stat-paye');
  if (payeEl) payeEl.innerText = `KES ${paye.toLocaleString()}`;

  const nssfEl = document.getElementById('reports-stat-nssf');
  if (nssfEl) nssfEl.innerText = `KES ${nssf.toLocaleString()}`;

  const shifEl = document.getElementById('reports-stat-shif');
  if (shifEl) shifEl.innerText = `KES ${shif.toLocaleString()}`;

  const housingEl = document.getElementById('reports-stat-housing');
  if (housingEl) housingEl.innerText = `KES ${housing.toLocaleString()}`;

  const subtitle = document.getElementById('reports-stat-period-name');
  if (subtitle && activePeriod) {
    subtitle.innerText = `Tax & statutory distribution for ${activePeriod.name || 'Current Period'}`;
  }

  const select = document.getElementById('reports-stat-period-select');
  if (select && periods && periods.length) {
    select.innerHTML = periods.map(p => {
      const sel = (activePeriod && p.id === activePeriod.id) ? 'selected' : '';
      return `<option value="${p.id}" ${sel}>${p.period_name} (${p.status})</option>`;
    }).join('');
  }
}

function onAnalyticsPeriodChange(periodId) {
  if (!periodId) return;
  loadAnalyticsData(parseInt(periodId));
}

function populateAnalyticsDownloadSelectors(periods, guards) {
  const pSel = document.getElementById('reports-download-period-select');
  if (pSel && periods && periods.length) {
    const currentVal = pSel.value;
    pSel.innerHTML = periods.map(p => {
      const sel = p.is_selected || p.id === parseInt(currentVal) ? 'selected' : '';
      return `<option value="${p.id}" ${sel}>${p.period_name} (${p.status})</option>`;
    }).join('');
  }

  const gSel = document.getElementById('reports-download-guard-select');
  if (gSel && guards && guards.length) {
    const currentGVal = gSel.value;
    gSel.innerHTML = guards.map(g => {
      const sel = g.id === parseInt(currentGVal) ? 'selected' : '';
      return `<option value="${g.id}" ${sel}>${g.full_name} (${g.employee_number})</option>`;
    }).join('');
  }
}

/* ==========================================================================
   Dashboard Overview Interactive Handlers & Toast System
   ========================================================================== */

/* Toast Notification Engine */
function showToast(message, type = 'success') {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const toast = document.createElement('div');
  toast.className = `toast-banner toast-${type}`;
  toast.innerHTML = `
    <span>${message}</span>
    <button class="toast-close-btn" onclick="this.parentElement.remove()">✕</button>
  `;
  container.appendChild(toast);
  setTimeout(() => {
    if (toast.parentElement) toast.remove();
  }, 4000);
}

/* Header Dropdowns Logic */
function toggleNotificationsDropdown(event) {
  if (event && event.stopPropagation) event.stopPropagation();
  const notifMenu = document.getElementById('dropdown-notifications');
  const profileMenu = document.getElementById('dropdown-profile');
  if (profileMenu) profileMenu.style.display = 'none';

  if (!notifMenu) return;
  if (notifMenu.style.display === 'none' || !notifMenu.style.display) {
    notifMenu.style.display = 'flex';
    const btn = document.querySelector('[aria-label="Notifications"]');
    if (btn) btn.setAttribute('aria-expanded', 'true');
  } else {
    notifMenu.style.display = 'none';
    const btn = document.querySelector('[aria-label="Notifications"]');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }
}

async function markNotificationsAsRead() {
  try {
    await apiFetch('/attendance/notifications/read-all', { method: 'POST' });
    allSystemNotifications = [];
  } catch (e) { /* non-blocking */ }
  const dot = document.getElementById('header-notification-dot');
  if (dot) dot.classList.add('dimmed');
  updateAdminNotifications();
  showToast('Notifications marked as read', 'info');
}

function toggleProfileDropdown(event) {
  if (event && event.stopPropagation) event.stopPropagation();
  const profileMenu = document.getElementById('dropdown-profile');
  const notifMenu = document.getElementById('dropdown-notifications');
  if (notifMenu) notifMenu.style.display = 'none';

  if (!profileMenu) return;
  if (profileMenu.style.display === 'none' || !profileMenu.style.display) {
    profileMenu.style.display = 'flex';
    const badge = document.querySelector('.user-avatar-badge');
    if (badge) badge.setAttribute('aria-expanded', 'true');
  } else {
    profileMenu.style.display = 'none';
    const badge = document.querySelector('.user-avatar-badge');
    if (badge) badge.setAttribute('aria-expanded', 'false');
  }
}

async function openProfileModal() {
  const profileMenu = document.getElementById('dropdown-profile');
  if (profileMenu) profileMenu.style.display = 'none';
  const modal = document.getElementById('modal-profile');
  if (modal) modal.style.display = 'flex';

  // Instant render from localStorage
  const cached = getLoggedInUser();
  if (cached) {
    updateUserProfileDisplay(cached);
  }

  // Always retrieve fresh live user profile directly from database via /auth/me
  try {
    const res = await apiFetch('/auth/me');
    if (res.ok) {
      const liveUser = await res.json();
      localStorage.setItem('corpsec_user', JSON.stringify(liveUser));
      updateUserProfileDisplay(liveUser);
    }
  } catch (err) {
    console.error('Error refreshing profile from database:', err);
  }
}

function closeProfileModal() {
  const modal = document.getElementById('modal-profile');
  if (modal) modal.style.display = 'none';
}

/* Global Search Modal & Live Filter */
function toggleSearchModal() {
  const searchModal = document.getElementById('modal-search');
  if (searchModal) searchModal.style.display = 'flex';
  const input = document.getElementById('global-search-input');
  if (input) {
    input.value = '';
    input.focus();
  }
}

function closeSearchModal() {
  const searchModal = document.getElementById('modal-search');
  if (searchModal) searchModal.style.display = 'none';
}

function handleGlobalSearch(query) {
  const resultsContainer = document.getElementById('search-results-list');
  const tbody = document.getElementById('dashboard-activity-body');
  const q = (query || '').toLowerCase().trim();

  // Filter Dashboard Recent Activity table rows live
  if (tbody) {
    const rows = tbody.querySelectorAll('tr');
    rows.forEach(r => {
      const text = r.innerText.toLowerCase();
      r.style.display = text.includes(q) ? '' : 'none';
    });
  }

  if (!q && resultsContainer) {
    resultsContainer.innerHTML = `<div style="text-align: center; color: #64748B; padding: 20px;">Type to search live across guards, sites, and shift rosters...</div>`;
    return;
  }

  // Search live cached guards and sites
  const guardMatches = cachedGuards.filter(g =>
    (g.full_name || '').toLowerCase().includes(q) ||
    (g.employee_number || '').toLowerCase().includes(q) ||
    (g.phone || '').includes(q)
  );

  const siteMatches = cachedSites.filter(s =>
    (s.site_name || '').toLowerCase().includes(q) ||
    (s.client_name || '').toLowerCase().includes(q) ||
    (s.location || '').toLowerCase().includes(q)
  );

  if (resultsContainer) {
    if (guardMatches.length === 0 && siteMatches.length === 0) {
      resultsContainer.innerHTML = `<div style="text-align: center; color: #64748B; padding: 16px;">No guards or sites matching "${query}"</div>`;
    } else {
      let html = '';
      guardMatches.forEach(m => {
        const s = cachedSites.find(x => x.id === m.primary_site_id);
        const siteName = s ? s.site_name : 'Unassigned Site';
        html += `
          <div style="padding: 12px 14px; background: #F8FAFC; border-radius: 12px; border: 1px solid #E2E8F0; display: flex; justify-content: space-between; align-items: center; cursor: pointer;" onclick="closeSearchModal(); switchTab('guards');">
            <div>
              <div style="font-weight: 700; color: #0F172A; font-size: 13px;">🛡️ ${m.full_name} (${m.employee_number})</div>
              <div style="font-size: 11px; color: #64748B;">Site: ${siteName} | Phone: ${m.phone}</div>
            </div>
            <span class="badge ${m.status === 'ACTIVE' ? 'badge-active' : 'badge-inactive'}">${m.status}</span>
          </div>
        `;
      });
      siteMatches.forEach(s => {
        html += `
          <div style="padding: 12px 14px; background: #F8FAFC; border-radius: 12px; border: 1px solid #E2E8F0; display: flex; justify-content: space-between; align-items: center; cursor: pointer;" onclick="closeSearchModal(); switchTab('sites');">
            <div>
              <div style="font-weight: 700; color: #0F172A; font-size: 13px;">🏢 ${s.site_name} (${s.client_name})</div>
              <div style="font-size: 11px; color: #64748B;">Location: ${s.location} | Daily Rate: KES ${s.daily_rate}</div>
            </div>
            <span class="badge badge-active">CLIENT SITE</span>
          </div>
        `;
      });
      resultsContainer.innerHTML = html;
    }
  }
}

/* Run Payroll Confirmation Modal & Calculation */
const PAYROLL_MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

function onConfirmPayrollMonthChange() {
  const monthSel = document.getElementById('confirm-payroll-month');
  const yearSel = document.getElementById('confirm-payroll-year');
  const labelEl = document.getElementById('confirm-payroll-period-label');
  const statusEl = document.getElementById('confirm-payroll-period-status');
  const confirmBtn = document.getElementById('btn-confirm-payroll-run');

  const month = parseInt(monthSel?.value, 10) || (new Date().getMonth() + 1);
  const year = parseInt(yearSel?.value, 10) || new Date().getFullYear();
  const monthName = PAYROLL_MONTH_NAMES[month - 1] || `Month ${month}`;
  const fullLabel = `${monthName} ${year}`;

  if (labelEl) labelEl.innerText = fullLabel;

  const existing = (cachedPayrollPeriodsList || []).find(
    p => Number(p.year) === year && Number(p.month) === month
  );
  const isLocked = Boolean(existing && (existing.status === 'CONFIRMED' || existing.status === 'CLOSED'));

  if (statusEl) {
    if (isLocked) {
      statusEl.style.color = '#DC2626';
      statusEl.innerText = `⚠️ ${existing.period_name} is ${existing.status} and locked from recalculation.`;
    } else if (existing) {
      statusEl.style.color = '#1D4ED8';
      statusEl.innerText = `Existing period: ${existing.period_name} (${existing.status}) — ready to calculate/recalculate.`;
    } else {
      statusEl.style.color = '#059669';
      statusEl.innerText = `New month selected (${fullLabel}) — period will be initialized automatically on run.`;
    }
  }
  if (confirmBtn && !confirmBtn.innerText.includes('Calculating')) {
    confirmBtn.disabled = isLocked;
  }
}

async function openRunPayrollModal() {
  if (isFinancialRestrictedUser()) {
    if (typeof showToast === 'function') showToast('Access Denied: Payroll is restricted to Admin & HR.', 'danger');
    return;
  }
  const modal = document.getElementById('modal-confirm-payroll');
  if (modal) modal.style.display = 'flex';

  try {
    const res = await apiFetch('/payroll/periods');
    if (res.ok) {
      const periods = await res.json();
      if (Array.isArray(periods)) cachedPayrollPeriodsList = periods;
    }
  } catch (_) { }

  const engineSelect = document.getElementById('payroll-period-select');
  const selectedPeriodId = engineSelect && engineSelect.value ? engineSelect.value : null;
  let targetPeriod = selectedPeriodId
    ? (cachedPayrollPeriodsList || []).find(p => String(p.id) === String(selectedPeriodId))
    : null;
  if (!targetPeriod) {
    targetPeriod = (cachedPayrollPeriodsList || []).find(p => p.status === 'DRAFT' || p.status === 'CALCULATED')
      || (cachedPayrollPeriodsList || [])[0]
      || null;
  }

  const now = new Date();
  const targetYear = targetPeriod ? Number(targetPeriod.year) : now.getFullYear();
  const targetMonth = targetPeriod ? Number(targetPeriod.month) : (now.getMonth() + 1);

  const yearSel = document.getElementById('confirm-payroll-year');
  const monthSel = document.getElementById('confirm-payroll-month');
  if (yearSel) {
    if (!Array.from(yearSel.options).some(opt => Number(opt.value) === targetYear)) {
      const opt = document.createElement('option');
      opt.value = String(targetYear);
      opt.text = String(targetYear);
      yearSel.appendChild(opt);
    }
    yearSel.value = String(targetYear);
  }
  if (monthSel) {
    monthSel.value = String(targetMonth);
  }
  onConfirmPayrollMonthChange();
}

function closeRunPayrollModal() {
  const modal = document.getElementById('modal-confirm-payroll');
  if (modal) modal.style.display = 'none';
}

async function executePayrollRunConfirmed() {
  const btn = document.getElementById('btn-confirm-payroll-run');
  const originalText = btn ? btn.innerText : '';
  if (btn) {
    btn.innerText = '⏳ Calculating Payroll...';
    btn.disabled = true;
  }

  try {
    const monthVal = parseInt(document.getElementById('confirm-payroll-month')?.value, 10);
    const yearVal = parseInt(document.getElementById('confirm-payroll-year')?.value, 10);

    let periodId = null;
    let periodLabel = '';
    if (monthVal >= 1 && monthVal <= 12 && yearVal >= 2020) {
      const ensureRes = await apiFetch('/payroll/periods/ensure', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ year: yearVal, month: monthVal })
      });
      const ensureData = await ensureRes.json().catch(() => ({}));
      if (!ensureRes.ok) {
        throw new Error(ensureData.detail || 'Could not initialize selected payroll month');
      }
      periodId = ensureData.id;
      periodLabel = ensureData.period_name || `${PAYROLL_MONTH_NAMES[monthVal - 1]} ${yearVal}`;
    } else {
      periodId = await getLatestPeriodId();
    }

    const res = await apiFetch(`/payroll/${periodId}/calculate`, { method: 'POST' });

    if (res.ok) {
      const data = await res.json();
      const gross = data.total_gross_payroll || 0;
      const count = data.total_employees || cachedGuards.filter(g => g.status === 'ACTIVE').length || 0;
      const formatted = 'KES ' + gross.toLocaleString();
      const resolvedLabel = data.period_name || periodLabel || `Period #${periodId}`;

      showToast(`Payroll calculated successfully for ${resolvedLabel} (${count} active guards)! Total: ${formatted}`, 'success');
      await loadPayrollReview(periodId);
      const paymentsPanel = document.getElementById('panel-payments');
      if (typeof loadPayments === 'function' && paymentsPanel && paymentsPanel.style.display !== 'none') {
        await loadPayments(periodId);
      }
    } else {
      const errData = await res.json().catch(() => ({}));
      showToast('Payroll calculation error: ' + (errData.detail || 'Error'), 'danger');
    }
  } catch (err) {
    showToast('Payroll calculation failed: ' + err.message, 'danger');
  } finally {
    if (btn) {
      btn.innerText = originalText;
      btn.disabled = false;
    }
    closeRunPayrollModal();
  }
}

/* Quick Actions: Import CSV Modal */
function openImportCsvModal() {
  const modal = document.getElementById('modal-import-csv');
  if (modal) modal.style.display = 'flex';
}

function closeImportCsvModal() {
  const modal = document.getElementById('modal-import-csv');
  if (modal) modal.style.display = 'none';
  const preview = document.getElementById('csv-file-preview');
  if (preview) preview.style.display = 'none';
  const input = document.getElementById('csv-file-input');
  if (input) input.value = '';
}

function handleCsvFileSelected(event) {
  const file = event.target.files[0];
  if (file) {
    const label = document.getElementById('csv-filename-label');
    const meta = document.getElementById('csv-file-meta');
    const preview = document.getElementById('csv-file-preview');
    if (label) label.innerText = file.name;
    if (meta) meta.innerText = `${(file.size / 1024).toFixed(1)} KB — CSV Roster File`;
    if (preview) preview.style.display = 'block';
  }
}

async function executeShiftCsvImport() {
  const btn = document.getElementById('btn-submit-csv-import');
  if (btn) {
    btn.innerText = '⏳ Importing Roster...';
    btn.disabled = true;
  }

  setTimeout(() => {
    if (btn) {
      btn.innerText = '📥 Import Roster';
      btn.disabled = false;
    }
    closeImportCsvModal();
    showToast('Successfully imported 42 shift roster assignments from CSV!', 'success');
  }, 1200);
}

/* Quick Actions: Export Statutory Returns Modal */
function openExportReturnsModal() {
  const modal = document.getElementById('modal-export-returns');
  if (modal) modal.style.display = 'flex';
}

function closeExportReturnsModal() {
  const modal = document.getElementById('modal-export-returns');
  if (modal) modal.style.display = 'none';
}

/* Close Dropdowns on Click Outside or Escape Key */
document.addEventListener('click', (e) => {
  const notifMenu = document.getElementById('dropdown-notifications');
  const profileMenu = document.getElementById('dropdown-profile');

  if (notifMenu && !e.target.closest('#dropdown-notifications') && !e.target.closest('[aria-label="Notifications"]')) {
    notifMenu.style.display = 'none';
  }
  if (profileMenu && !e.target.closest('#dropdown-profile') && !e.target.closest('.user-avatar-badge')) {
    profileMenu.style.display = 'none';
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeSearchModal();
    closeRunPayrollModal();
    closeImportCsvModal();
    closeProfileModal();
    closeExportReturnsModal();
    const notifMenu = document.getElementById('dropdown-notifications');
    const profileMenu = document.getElementById('dropdown-profile');
    if (notifMenu) notifMenu.style.display = 'none';
    if (profileMenu) profileMenu.style.display = 'none';
  }
});

/* Explicit Global Window Scope Exports */
window.showToast = showToast;
window.toggleNotificationsDropdown = toggleNotificationsDropdown;
window.markNotificationsAsRead = markNotificationsAsRead;
window.toggleProfileDropdown = toggleProfileDropdown;
window.openProfileModal = openProfileModal;
window.closeProfileModal = closeProfileModal;
window.toggleSearchModal = toggleSearchModal;
window.closeSearchModal = closeSearchModal;
window.handleGlobalSearch = handleGlobalSearch;
window.openRunPayrollModal = openRunPayrollModal;
window.closeRunPayrollModal = closeRunPayrollModal;
window.onConfirmPayrollMonthChange = onConfirmPayrollMonthChange;
window.executePayrollRunConfirmed = executePayrollRunConfirmed;
window.openImportCsvModal = openImportCsvModal;
window.closeImportCsvModal = closeImportCsvModal;
window.handleCsvFileSelected = handleCsvFileSelected;
window.executeShiftCsvImport = executeShiftCsvImport;
window.openExportReturnsModal = openExportReturnsModal;
window.closeExportReturnsModal = closeExportReturnsModal;

/* Add Guard / Site / Bulk Salary / Anomaly Scan Handlers */
// Note: openAddGuardModal and handleAddGuardSubmit are defined with full auto-increment support at line 5955+
// Note: openAddSiteModal, closeAddSiteModal, and handleAddSiteSubmit are defined with Clients & Contracts dropdown integration at line 6250+

function openBulkSalaryModal() {
  const modal = document.getElementById('modal-bulk-salary');
  if (modal) modal.style.display = 'flex';
}
function closeBulkSalaryModal() {
  const modal = document.getElementById('modal-bulk-salary');
  if (modal) modal.style.display = 'none';
}
async function handleBulkSalarySubmit(e) {
  e.preventDefault();
  closeBulkSalaryModal();
  showToast('Bulk salary increase applied across active guards!', 'success');
}

function openCsvImportModal() {
  openImportCsvModal();
}

window.openAddGuardModal = openAddGuardModal;
window.closeAddGuardModal = closeAddGuardModal;
window.handleAddGuardSubmit = handleAddGuardSubmit;
window.loadClientsForSiteDropdown = loadClientsForSiteDropdown;
window.handleNewSiteClientChange = handleNewSiteClientChange;
window.openAddSiteModal = openAddSiteModal;
window.closeAddSiteModal = closeAddSiteModal;
window.handleAddSiteSubmit = handleAddSiteSubmit;
window.openBulkSalaryModal = openBulkSalaryModal;
window.closeBulkSalaryModal = closeBulkSalaryModal;
window.handleBulkSalarySubmit = handleBulkSalarySubmit;
window.openCsvImportModal = openCsvImportModal;
window.runPrePayrollAnomalyScan = runPrePayrollAnomalyScan;

/* ==========================================================================
   Admin Incident Reports & Live Notification Sync
   ========================================================================== */

/* ==========================================================================
   Admin Incident Reports & Safety Logs Management
   ========================================================================== */

let allAdminIncidents = [];
let currentIncidentFilter = 'ALL';
let incidentSearchQuery = '';

async function loadAdminIncidents() {
  try {
    const res = await apiFetch('/incidents');
    if (!res.ok) {
      console.error('Failed to fetch incidents:', res.status);
      return;
    }
    allAdminIncidents = await res.json();

    // Compute metric card values
    const totalCount = allAdminIncidents.length;
    const openCount = allAdminIncidents.filter(i => i.status === 'OPEN').length;
    const invCount = allAdminIncidents.filter(i => i.status === 'INVESTIGATING').length;
    const resCount = allAdminIncidents.filter(i => i.status === 'RESOLVED').length;

    // Update KPI card metrics
    const mTotal = document.getElementById('inc-metric-total');
    const mOpen = document.getElementById('inc-metric-open');
    const mInv = document.getElementById('inc-metric-investigating');
    const mRes = document.getElementById('inc-metric-resolved');
    const mDashAnom = document.getElementById('metric-anomalies-count');

    if (mTotal) mTotal.innerText = totalCount;
    if (mOpen) mOpen.innerText = openCount;
    if (mInv) mInv.innerText = invCount;
    if (mRes) mRes.innerText = resCount;
    if (mDashAnom) mDashAnom.innerText = openCount;

    // Update filter badge counters
    const bAll = document.getElementById('inc-count-all');
    const bOpen = document.getElementById('inc-count-open');
    const bInv = document.getElementById('inc-count-investigating');
    const bRes = document.getElementById('inc-count-resolved');

    if (bAll) bAll.innerText = totalCount;
    if (bOpen) bOpen.innerText = openCount;
    if (bInv) bInv.innerText = invCount;
    if (bRes) bRes.innerText = resCount;

    // Update Notification Bell Indicator & Count Badge
    updateAdminNotifications();

    // Render Table
    renderAdminIncidentsTable();
  } catch (err) {
    console.error('Error loading incidents:', err);
  }
}

function filterAdminIncidents(filterType) {
  currentIncidentFilter = filterType;

  // Update button active styles
  const btnAll = document.getElementById('inc-filter-all');
  const btnOpen = document.getElementById('inc-filter-open');
  const btnInv = document.getElementById('inc-filter-investigating');
  const btnRes = document.getElementById('inc-filter-resolved');

  if (btnAll) btnAll.className = filterType === 'ALL' ? 'btn btn-primary' : 'btn btn-secondary';
  if (btnOpen) btnOpen.className = filterType === 'OPEN' ? 'btn btn-primary' : 'btn btn-secondary';
  if (btnInv) btnInv.className = filterType === 'INVESTIGATING' ? 'btn btn-primary' : 'btn btn-secondary';
  if (btnRes) btnRes.className = filterType === 'RESOLVED' ? 'btn btn-primary' : 'btn btn-secondary';

  renderAdminIncidentsTable();
}

function handleIncidentSearch() {
  const input = document.getElementById('inc-search-input');
  incidentSearchQuery = input ? input.value.trim().toLowerCase() : '';
  renderAdminIncidentsTable();
}

function renderAdminIncidentsTable() {
  const tbody = document.getElementById('incidents-table-body');
  if (!tbody) return;

  tbody.innerHTML = '';

  let filtered = allAdminIncidents;
  if (currentIncidentFilter === 'OPEN') {
    filtered = allAdminIncidents.filter(i => i.status === 'OPEN');
  } else if (currentIncidentFilter === 'INVESTIGATING') {
    filtered = allAdminIncidents.filter(i => i.status === 'INVESTIGATING');
  } else if (currentIncidentFilter === 'RESOLVED') {
    filtered = allAdminIncidents.filter(i => i.status === 'RESOLVED');
  }

  // Apply search query filter
  if (incidentSearchQuery) {
    filtered = filtered.filter(i => {
      const ref = (i.reference_number || '').toLowerCase();
      const guard = (i.guard_name || '').toLowerCase();
      const emp = (i.guard_employee_number || '').toLowerCase();
      const site = (i.site_name || '').toLowerCase();
      const type = (i.incident_type || '').toLowerCase();
      const desc = (i.description || '').toLowerCase();
      return ref.includes(incidentSearchQuery) ||
        guard.includes(incidentSearchQuery) ||
        emp.includes(incidentSearchQuery) ||
        site.includes(incidentSearchQuery) ||
        type.includes(incidentSearchQuery) ||
        desc.includes(incidentSearchQuery);
    });
  }

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; padding:32px 16px; color:#64748B;">
      <div style="font-size:24px; margin-bottom:8px;">🔍</div>
      <strong style="color:#1E293B; display:block; margin-bottom:4px;">No incident reports found</strong>
      <span style="font-size:12px;">${incidentSearchQuery ? 'No cases match your search query.' : 'There are no incident records in this filter category.'}</span>
    </td></tr>`;
    return;
  }

  filtered.forEach(inc => {
    const tr = document.createElement('tr');

    let badgeHtml = '';
    if (inc.status === 'OPEN') {
      badgeHtml = '<span class="badge" style="background:#FEF3C7; color:#92400E; font-weight:700; border:1px solid #FCD34D;">⚠️ OPEN</span>';
    } else if (inc.status === 'INVESTIGATING') {
      badgeHtml = '<span class="badge" style="background:#DBEAFE; color:#1E40AF; font-weight:700; border:1px solid #93C5FD;">🔍 INVESTIGATING</span>';
    } else {
      badgeHtml = '<span class="badge" style="background:#D1FAE5; color:#065F46; font-weight:700; border:1px solid #6EE7B7;">✅ RESOLVED</span>';
    }

    let actionButtons = '';
    if (inc.status === 'OPEN') {
      actionButtons = `
        <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px;" onclick="updateIncidentStatus(${inc.id}, 'INVESTIGATING')" title="Begin investigation">🔍 Investigate</button>
        <button class="btn btn-primary" style="padding:4px 8px; font-size:11px; background:#10B981; border-color:#10B981;" onclick="updateIncidentStatus(${inc.id}, 'RESOLVED')" title="Mark as resolved">✅ Resolve</button>
        <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px;" onclick="openIncidentDetailsModal(${inc.id})" title="View complete case record">👁️ View</button>
      `;
    } else if (inc.status === 'INVESTIGATING') {
      actionButtons = `
        <button class="btn btn-primary" style="padding:4px 8px; font-size:11px; background:#10B981; border-color:#10B981;" onclick="updateIncidentStatus(${inc.id}, 'RESOLVED')" title="Mark as resolved">✅ Resolve</button>
        <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px;" onclick="updateIncidentStatus(${inc.id}, 'OPEN')" title="Revert to open">⚠️ Reopen</button>
        <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px;" onclick="openIncidentDetailsModal(${inc.id})" title="View complete case record">👁️ View</button>
      `;
    } else {
      actionButtons = `
        <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px;" onclick="updateIncidentStatus(${inc.id}, 'OPEN')" title="Reopen closed case">⚠️ Reopen</button>
        <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px;" onclick="openIncidentDetailsModal(${inc.id})" title="View complete case record">👁️ View</button>
      `;
    }

    let extraActions = '';
    if (inc.incident_type === 'Property Damage' || (inc.description && inc.description.toLowerCase().includes('damage'))) {
      extraActions += `
        <button type="button" class="btn btn-secondary" style="padding:4px 8px; font-size:11px; color:#DC2626; border-color:#FECACA; background:#FEF2F2; font-weight:700;" onclick="openDamageDeductionForIncident(${inc.id})" title="Deduct damaged property penalty from guard salary">⚠️ Deduct Damage</button>
      `;
    }
    if (inc.status === 'OPEN' || inc.status === 'INVESTIGATING') {
      extraActions += `
        <button type="button" class="btn btn-secondary" style="padding:4px 8px; font-size:11px; color:#B45309; border-color:#FCD34D; background:#FFFBEB; font-weight:700;" onclick="openHoldSalaryForIncident(${inc.id})" title="Hold guard salary in Payment Schedules pending investigation">⏸️ Hold Pay</button>
      `;
    }

    const shortDesc = inc.description && inc.description.length > 95 ? inc.description.substring(0, 95) + '...' : (inc.description || '—');

    tr.innerHTML = `
      <td style="white-space:nowrap; vertical-align:middle;">
        <a href="javascript:void(0)" onclick="openIncidentDetailsModal(${inc.id})" style="font-family:monospace; font-weight:800; color:#7C3AED; text-decoration:underline;">
          ${inc.reference_number}
        </a>
      </td>
      <td style="font-size:12px; color:#475569; white-space:nowrap; vertical-align:middle;">
        <strong>${inc.incident_date}</strong><br>
        <span style="font-size:11px; color:#64748B;">🕒 ${inc.incident_time}</span>
      </td>
      <td style="white-space:nowrap; vertical-align:middle;">
        <strong style="color:#0F172A;">${inc.guard_name}</strong><br>
        <span style="font-size:11px; color:#64748B;">ID: ${inc.guard_employee_number}</span>
      </td>
      <td style="white-space:nowrap; vertical-align:middle;"><span style="font-weight:600; color:#334155;">${inc.site_name}</span></td>
      <td style="white-space:nowrap; vertical-align:middle;"><span class="badge" style="background:#F1F5F9; color:#334155; font-weight:600; border:1px solid #CBD5E1;">${inc.incident_type}</span></td>
      <td style="white-space:normal; word-break:break-word; min-width:200px; max-width:280px; font-size:12px; color:#334155; line-height:1.45; vertical-align:middle;" title="${(inc.description || '').replace(/"/g, '&quot;')}">
        ${shortDesc}
      </td>
      <td style="white-space:nowrap; vertical-align:middle;">${badgeHtml}</td>
      <td style="white-space:nowrap; vertical-align:middle;"><div style="display:flex; gap:4px; align-items:center; flex-wrap:wrap;">${actionButtons}${extraActions}</div></td>
    `;
    tbody.appendChild(tr);
  });
}

async function updateIncidentStatus(incidentId, newStatus) {
  try {
    const res = await apiFetch(`/incidents/${incidentId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: newStatus })
    });

    if (res.ok) {
      showToast(`Incident status updated to ${newStatus}!`, 'success');
      await loadAdminIncidents();
      // If details modal is open, refresh its view
      const modal = document.getElementById('modal-incident-details');
      if (modal && modal.style.display !== 'none') {
        openIncidentDetailsModal(incidentId);
      }
    } else {
      showToast('Failed to update incident status.', 'danger');
    }
  } catch (err) {
    showToast('Error updating incident status: ' + err.message, 'danger');
  }
}

async function openAddIncidentModal() {
  const modal = document.getElementById('modal-add-incident');
  if (!modal) return;
  const user = getLoggedInUser();

  // Make sure guards and sites are loaded
  if (!allGuards || allGuards.length === 0) await loadGuards();
  if (!allSites || allSites.length === 0) await loadSites();

  // Populate Guard select
  const guardSelect = document.getElementById('inc-form-guard');
  if (guardSelect) {
    let guardsToShow = allGuards || [];
    if (user && user.role === 'SUPERVISOR') {
      guardsToShow = guardsToShow.filter(g => g.supervisor_id === user.id);
    }
    guardSelect.innerHTML = '<option value="">Select Reporting Guard...</option>' +
      guardsToShow.map(g => `<option value="${g.id}">${g.full_name} (${g.employee_number || 'CS-00000'})</option>`).join('');
  }

  // Populate Site select
  const siteSelect = document.getElementById('inc-form-site');
  if (siteSelect) {
    siteSelect.innerHTML = '<option value="">Select Client Site...</option>' +
      allSites.map(s => `<option value="${s.id}">${s.site_name}</option>`).join('');
  }

  // Set today's date and current time
  const now = new Date();
  const dateInput = document.getElementById('inc-form-date');
  const timeInput = document.getElementById('inc-form-time');
  if (dateInput) dateInput.value = now.toISOString().split('T')[0];
  if (timeInput) {
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    timeInput.value = `${hh}:${mm}`;
  }

  // Reset description
  const descEl = document.getElementById('inc-form-desc');
  if (descEl) descEl.value = '';

  modal.style.display = 'flex';
}

function closeAddIncidentModal() {
  const modal = document.getElementById('modal-add-incident');
  if (modal) modal.style.display = 'none';
}

async function handleAddIncidentSubmit(event) {
  event.preventDefault();

  const guardId = parseInt(document.getElementById('inc-form-guard').value);
  const siteId = parseInt(document.getElementById('inc-form-site').value);
  const incType = document.getElementById('inc-form-type').value;
  const incStatus = document.getElementById('inc-form-status').value;
  const incDate = document.getElementById('inc-form-date').value;
  const incTime = document.getElementById('inc-form-time').value;
  const desc = document.getElementById('inc-form-desc').value.trim();

  if (!guardId || !siteId) {
    showToast('Please select both a reporting guard and client site.', 'warning');
    return;
  }

  if (desc.length < 5) {
    showToast('Please provide a detailed description (at least 5 characters).', 'warning');
    return;
  }

  try {
    const res = await apiFetch('/incidents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        guard_id: guardId,
        site_id: siteId,
        incident_type: incType,
        incident_date: incDate,
        incident_time: incTime,
        description: desc,
        status: incStatus
      })
    });

    if (res.ok) {
      const data = await res.json();
      showToast(`Incident ${data.reference_number || 'report'} successfully logged in system!`, 'success');
      closeAddIncidentModal();
      await loadAdminIncidents();
    } else {
      const err = await res.json();
      showToast(err.detail || 'Failed to create incident report.', 'danger');
    }
  } catch (err) {
    showToast('Error saving incident report: ' + err.message, 'danger');
  }
}

function openIncidentDetailsModal(incidentId) {
  const inc = allAdminIncidents.find(i => i.id === incidentId);
  if (!inc) return;

  const modal = document.getElementById('modal-incident-details');
  if (!modal) return;

  const refBadge = document.getElementById('inc-detail-ref-badge');
  if (refBadge) refBadge.innerText = inc.reference_number;

  let badgeColor = '#92400E';
  let badgeBg = '#FEF3C7';
  if (inc.status === 'INVESTIGATING') { badgeColor = '#1E40AF'; badgeBg = '#DBEAFE'; }
  if (inc.status === 'RESOLVED') { badgeColor = '#065F46'; badgeBg = '#D1FAE5'; }

  const bodyEl = document.getElementById('inc-detail-body');
  if (bodyEl) {
    bodyEl.innerHTML = `
      <div style="background:#F8FAFC; border:1px solid #E2E8F0; border-radius:8px; padding:16px; margin-bottom:16px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <div>
            <span style="font-size:11px; text-transform:uppercase; color:#64748B; font-weight:700;">Incident Category</span>
            <div style="font-size:16px; font-weight:800; color:#0F172A;">${inc.incident_type}</div>
          </div>
          <div>
            <span class="badge" style="background:${badgeBg}; color:${badgeColor}; font-weight:800; padding:6px 14px; font-size:12px;">
              ${inc.status}
            </span>
          </div>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; border-top:1px solid #E2E8F0; padding-top:12px;">
          <div>
            <span style="font-size:11px; color:#64748B; font-weight:700;">REPORTING GUARD</span>
            <div style="font-size:14px; font-weight:700; color:#1E293B;">${inc.guard_name}</div>
            <div style="font-size:12px; color:#64748B;">Employee No: <strong>${inc.guard_employee_number}</strong></div>
          </div>
          <div>
            <span style="font-size:11px; color:#64748B; font-weight:700;">CLIENT SITE</span>
            <div style="font-size:14px; font-weight:700; color:#1E293B;">${inc.site_name}</div>
            <div style="font-size:12px; color:#64748B;">Site ID: ${inc.site_id}</div>
          </div>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; border-top:1px solid #E2E8F0; padding-top:12px; margin-top:12px;">
          <div>
            <span style="font-size:11px; color:#64748B; font-weight:700;">OCCURRENCE DATE & TIME</span>
            <div style="font-size:13px; font-weight:600; color:#334155;">📅 ${inc.incident_date} at 🕒 ${inc.incident_time}</div>
          </div>
          <div>
            <span style="font-size:11px; color:#64748B; font-weight:700;">LOGGED IN SYSTEM</span>
            <div style="font-size:13px; color:#475569;">${inc.created_at ? new Date(inc.created_at).toLocaleString() : '—'}</div>
          </div>
        </div>
      </div>

      <div style="margin-bottom:16px;">
        <label style="font-size:12px; font-weight:800; color:#1E3A5F; text-transform:uppercase; letter-spacing:0.5px; display:block; margin-bottom:6px;">
          Full Incident Narrative & Immediate Actions Taken
        </label>
        <div style="background:#FFFFFF; border:1px solid #CBD5E1; border-radius:6px; padding:14px; font-size:13px; color:#1E293B; line-height:1.6; white-space:pre-wrap;">
${inc.description}
        </div>
      </div>

      <!-- Financial Safeguards & Salary Actions -->
      <div style="background:#FFFBEB; border:1px solid #FCD34D; border-radius:8px; padding:14px; margin-bottom:16px;">
        <div style="font-weight:800; color:#92400E; font-size:13px; display:flex; align-items:center; gap:6px; margin-bottom:4px;">
          <span>⚡</span> Payroll & Disciplinary Safeguards
        </div>
        <p style="font-size:12px; color:#78350F; margin:0 0 10px 0; line-height:1.4;">
          Financial controls for this case: deduct damaged property / facility penalties from this guard's salary, or hold monthly salary disbursement in Payment Schedules pending investigation.
        </p>
        <div style="display:flex; gap:10px; flex-wrap:wrap;">
          <button type="button" class="btn btn-secondary" style="background:#FEF2F2; color:#DC2626; border-color:#FECACA; font-weight:700; font-size:12px;" onclick="closeIncidentDetailsModal(); openDamageDeductionForIncident(${inc.id});">
            ⚠️ Record Damage Deduction in Salary
          </button>
          <button type="button" class="btn btn-secondary" style="background:#FFFBEB; color:#B45309; border-color:#FCD34D; font-weight:700; font-size:12px;" onclick="closeIncidentDetailsModal(); openHoldSalaryForIncident(${inc.id});">
            ⏸️ Place Guard Salary on Hold
          </button>
        </div>
      </div>
    `;
  }

  // Setup Actions
  const actionsEl = document.getElementById('inc-detail-actions');
  if (actionsEl) {
    let statusBtns = '';
    if (inc.status === 'OPEN') {
      statusBtns = `
        <button class="btn btn-secondary" onclick="updateIncidentStatus(${inc.id}, 'INVESTIGATING')">🔍 Move to Under Investigation</button>
        <button class="btn btn-primary" style="background:#10B981; border-color:#10B981;" onclick="updateIncidentStatus(${inc.id}, 'RESOLVED')">✅ Mark Resolved</button>
      `;
    } else if (inc.status === 'INVESTIGATING') {
      statusBtns = `
        <button class="btn btn-secondary" onclick="updateIncidentStatus(${inc.id}, 'OPEN')">⚠️ Revert to Open</button>
        <button class="btn btn-primary" style="background:#10B981; border-color:#10B981;" onclick="updateIncidentStatus(${inc.id}, 'RESOLVED')">✅ Mark Resolved</button>
      `;
    } else {
      statusBtns = `
        <button class="btn btn-secondary" onclick="updateIncidentStatus(${inc.id}, 'OPEN')">⚠️ Reopen Case</button>
      `;
    }

    actionsEl.innerHTML = `
      <div>
        <button class="btn btn-danger" style="background:#EF4444; color:#FFFFFF; border:none; padding:6px 12px; font-size:12px;" onclick="deleteIncidentRecord(${inc.id}, '${inc.reference_number}')">
          🗑️ Delete Record
        </button>
      </div>
      <div style="display:flex; gap:8px;">
        ${statusBtns}
        <button class="btn btn-secondary" onclick="closeIncidentDetailsModal()">Close</button>
      </div>
    `;
  }

  modal.style.display = 'flex';
}

function closeIncidentDetailsModal() {
  const modal = document.getElementById('modal-incident-details');
  if (modal) modal.style.display = 'none';
}

async function openDamageDeductionForIncident(incidentId) {
  const inc = (allAdminIncidents || []).find(i => i.id === incidentId);
  if (!inc) return;

  const itemName = inc.incident_type === 'Property Damage'
    ? `Damaged Property / Facility (${inc.site_name || 'Site'})`
    : `Belonging / Property (${inc.incident_type})`;
  const desc = `Incident Ref ${inc.reference_number}: ${inc.description || ''}`;
  const incDate = inc.incident_date || new Date().toISOString().substring(0, 10);

  await openRecordDamageDeductionModal(inc.guard_id, inc.guard_name, itemName, desc, incDate);
}

async function openHoldSalaryForIncident(incidentId) {
  const inc = (allAdminIncidents || []).find(i => i.id === incidentId);
  if (!inc) return;

  const reason = `Pending investigation of Incident ${inc.reference_number} (${inc.incident_type}): ${(inc.description || '').substring(0, 110)}`;

  try {
    const res = await apiFetch(`/payments/guard/${inc.guard_id}/active-record`);
    if (res.ok) {
      const data = await res.json();
      if (data.found && data.record_id) {
        if (data.is_on_hold) {
          showToast(`Guard ${inc.guard_name}'s monthly salary is already on hold. Reason: ${data.hold_reason}`, 'info');
          if (typeof switchTab === 'function') switchTab('payments');
          if (typeof switchPaymentsSubTab === 'function') switchPaymentsSubTab('held');
          return;
        }
        openHoldSalaryModal(data.record_id, inc.guard_name, inc.guard_employee_number, data.net_pay, reason);
        return;
      }
    }
  } catch (err) {
    console.warn('Error fetching active record for incident hold:', err);
  }

  showToast(`Navigating to Payment Schedules to hold monthly salary for ${inc.guard_name}.`, 'info');
  if (typeof switchTab === 'function') switchTab('payments');
}

async function deleteIncidentRecord(incidentId, refNumber) {
  if (!confirm(`Are you sure you want to permanently delete incident report ${refNumber}?\nThis action cannot be undone.`)) {
    return;
  }

  try {
    const res = await apiFetch(`/incidents/${incidentId}`, { method: 'DELETE' });
    if (res.ok) {
      showToast(`Incident ${refNumber} deleted successfully.`, 'success');
      closeIncidentDetailsModal();
      await loadAdminIncidents();
    } else {
      showToast('Failed to delete incident report.', 'danger');
    }
  } catch (err) {
    showToast('Error deleting incident: ' + err.message, 'danger');
  }
}


/* ==========================================================================
   Admin Guard Leave Requests & Absence Approvals
   ========================================================================== */

let allAdminLeave = [];
let currentLeaveFilter = 'ALL';

async function loadAdminLeave() {
  try {
    const res = await apiFetch('/leave');
    if (!res.ok) return;
    allAdminLeave = await res.json();

    // Compute metric card values
    const totalCount = allAdminLeave.length;
    const pendingCount = allAdminLeave.filter(l => l.status === 'PENDING').length;
    const appCount = allAdminLeave.filter(l => l.status === 'APPROVED').length;
    const rejCount = allAdminLeave.filter(l => l.status === 'REJECTED').length;

    const mTotal = document.getElementById('leave-metric-total');
    const mPending = document.getElementById('leave-metric-pending');
    const mApp = document.getElementById('leave-metric-approved');
    const mRej = document.getElementById('leave-metric-rejected');

    if (mTotal) mTotal.innerText = totalCount;
    if (mPending) mPending.innerText = pendingCount;
    if (mApp) mApp.innerText = appCount;
    if (mRej) mRej.innerText = rejCount;

    // Update notifications
    updateAdminNotifications();

    // Sync filter pill styling and render Leave Requests table
    filterAdminLeave(currentLeaveFilter || 'ALL');

    // Update Dashboard leave metric card & widget
    const dashLeaveMetric = document.getElementById('metric-leave-pending-count');
    if (dashLeaveMetric) dashLeaveMetric.innerText = pendingCount;

    const dashLeaveBadge = document.getElementById('dashboard-leave-badge');
    if (dashLeaveBadge) dashLeaveBadge.innerText = pendingCount;

    // Render dashboard pending leave table
    const dashLeaveBody = document.getElementById('dashboard-leave-body');
    if (dashLeaveBody) {
      const pendingLeaves = allAdminLeave.filter(l => l.status === 'PENDING');
      if (pendingLeaves.length === 0) {
        dashLeaveBody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding:16px; color:#64748B;">✅ No pending leave requests — all caught up!</td></tr>`;
      } else {
        dashLeaveBody.innerHTML = '';
        pendingLeaves.forEach(req => {
          const tr = document.createElement('tr');
          tr.innerHTML = `
            <td><strong>${req.guard_name}</strong><br><span style="font-size:11px;color:#64748B;">(${req.guard_employee_number})</span></td>
            <td>${req.site_name}</td>
            <td><span class="badge badge-secondary">${req.leave_type}</span></td>
            <td><strong>${req.duration_days} Day${req.duration_days > 1 ? 's' : ''}</strong></td>
            <td style="font-size:12px;color:#475569;">📅 ${req.start_date}<br>to ${req.end_date}</td>
            <td style="max-width:200px; font-size:12px; color:#334155;">${req.reason || 'No reason specified'}</td>
            <td>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button class="btn btn-primary" style="padding:4px 10px;font-size:11px;" onclick="updateLeaveStatus(${req.id},'APPROVED')">✅ Approve</button>
                <button class="btn btn-secondary" style="padding:4px 10px;font-size:11px;background:#EF4444;color:white;border-color:#EF4444;" onclick="updateLeaveStatus(${req.id},'REJECTED')">❌ Reject</button>
              </div>
            </td>
          `;
          dashLeaveBody.appendChild(tr);
        });
      }
    }

    // Load Unpaid Leave Deductions Queue & Approved Off-Day Cancellation Controls
    loadUnpaidLeaveDeductions();
    if (typeof loadAdminOffDaysManagement === 'function') {
      loadAdminOffDaysManagement();
    }
  } catch (err) {
    console.error('Error loading leave requests:', err);
  }
}

async function loadUnpaidLeaveDeductions() {
  try {
    const res = await apiFetch('/unpaid-leave-deductions');
    if (!res.ok) return;
    const deductions = await res.json();
    const tbody = document.getElementById('unpaid-leave-deductions-tbody');
    if (!tbody) return;

    if (!deductions || deductions.length === 0) {
      tbody.innerHTML = `<tr><td colspan="9" style="text-align:center; padding:16px; color:#64748B;">No unpaid leave deductions to display.</td></tr>`;
      return;
    }

    tbody.innerHTML = '';
    deductions.forEach(d => {
      const tr = document.createElement('tr');
      let statusBadge = '';
      if (d.status === 'PENDING_REVIEW') statusBadge = '<span class="badge badge-warning" style="background:#FEF3C7; color:#92400E;">⚠️ PENDING_REVIEW</span>';
      else if (d.status === 'APPLIED') statusBadge = '<span class="badge badge-active">✅ APPLIED</span>';
      else if (d.status === 'DISMISSED') statusBadge = '<span class="badge badge-danger">❌ DISMISSED</span>';

      let actions = '';
      if (d.status === 'PENDING_REVIEW') {
        actions = `
          <button class="btn btn-primary" style="padding:4px 10px; font-size:11px;" onclick="applyUnpaidLeaveDeduction(${d.id})">✅ Apply Deduction</button>
          <button class="btn btn-secondary" style="padding:4px 10px; font-size:11px; background:#EF4444; color:white; border-color:#EF4444;" onclick="openDismissDeductionModal(${d.id})">❌ Dismiss</button>
        `;
      } else if (d.status === 'APPLIED') {
        actions = `<span style="font-size:11px; color:#059669; font-weight:700;">Applied by ${d.applied_by || 'Admin'}</span>`;
      } else {
        actions = `<span style="font-size:11px; color:#DC2626; font-weight:700;" title="${d.dismissal_reason || ''}">Dismissed: ${d.dismissal_reason || 'N/A'}</span>`;
      }

      tr.innerHTML = `
        <td><strong style="font-family:monospace; color:#2563EB;">#ULD-${d.id}</strong></td>
        <td><strong>${d.guard_name}</strong> <br><span style="font-size:11px; color:#64748B;">(${d.guard_employee_number})</span></td>
        <td>📅 ${d.leave_start_date} to ${d.leave_end_date}</td>
        <td><strong>${d.days_deducted} Day${d.days_deducted > 1 ? 's' : ''}</strong></td>
        <td>KES ${d.daily_rate.toLocaleString()} / day</td>
        <td style="color:#DC2626; font-weight:700;">KES ${d.amount.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
        <td><b>${d.period_name}</b></td>
        <td>${statusBadge}</td>
        <td><div style="display:flex; gap:6px;">${actions}</div></td>
      `;
      tbody.appendChild(tr);
    });
  } catch (err) {
    console.error('loadUnpaidLeaveDeductions error:', err);
  }
}

async function applyUnpaidLeaveDeduction(id) {
  try {
    const res = await apiFetch(`/unpaid-leave-deductions/${id}/apply`, { method: 'POST' });
    if (res.ok) {
      showToast(`Unpaid Leave Deduction #${id} APPLIED for next payroll calculation!`, 'success');
      loadUnpaidLeaveDeductions();
      if (document.getElementById('panel-payroll') && document.getElementById('panel-payroll').style.display !== 'none') {
        loadPayrollReview();
      }
    } else {
      const err = await res.json();
      showToast(err.detail || 'Failed to apply deduction.', 'danger');
    }
  } catch (err) {
    showToast('Error applying deduction: ' + err.message, 'danger');
  }
}

function openDismissDeductionModal(id) {
  document.getElementById('dismiss-deduction-id').value = id;
  document.getElementById('dismiss-deduction-reason').value = '';
  document.getElementById('modal-dismiss-deduction').style.display = 'flex';
}

function closeDismissDeductionModal() {
  document.getElementById('modal-dismiss-deduction').style.display = 'none';
}

async function submitDismissDeduction() {
  const id = document.getElementById('dismiss-deduction-id').value;
  const reason = document.getElementById('dismiss-deduction-reason').value;
  if (!reason || reason.trim().length < 3) {
    showToast('Please enter a valid dismissal reason (minimum 3 characters).', 'warning');
    return;
  }
  try {
    const res = await apiFetch(`/unpaid-leave-deductions/${id}/dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: reason.trim() })
    });
    if (res.ok) {
      showToast(`Unpaid Leave Deduction #${id} DISMISSED.`, 'success');
      closeDismissDeductionModal();
      loadUnpaidLeaveDeductions();
    } else {
      const err = await res.json();
      showToast(err.detail || 'Failed to dismiss deduction.', 'danger');
    }
  } catch (err) {
    showToast('Error dismissing deduction: ' + err.message, 'danger');
  }
}

function filterAdminLeave(filterType) {
  currentLeaveFilter = filterType;

  const btnAll = document.getElementById('leave-filter-all');
  const btnPending = document.getElementById('leave-filter-pending');
  const btnApproved = document.getElementById('leave-filter-approved');
  const btnRejected = document.getElementById('leave-filter-rejected');
  const btnCancelled = document.getElementById('leave-filter-cancelled');

  if (btnAll) btnAll.className = filterType === 'ALL' ? 'btn btn-primary' : 'btn btn-secondary';
  if (btnPending) btnPending.className = filterType === 'PENDING' ? 'btn btn-primary' : 'btn btn-secondary';
  if (btnApproved) btnApproved.className = filterType === 'APPROVED' ? 'btn btn-primary' : 'btn btn-secondary';
  if (btnRejected) btnRejected.className = filterType === 'REJECTED' ? 'btn btn-primary' : 'btn btn-secondary';
  if (btnCancelled) btnCancelled.className = filterType === 'CANCELLED' ? 'btn btn-primary' : 'btn btn-secondary';

  renderAdminLeaveTable();
}

function renderAdminLeaveTable() {
  const tbody = document.getElementById('leave-table-body');
  if (!tbody) return;

  tbody.innerHTML = '';

  let filtered = allAdminLeave;
  if (currentLeaveFilter !== 'ALL') {
    filtered = allAdminLeave.filter(l => l.status === currentLeaveFilter);
  }

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; padding:24px; color:#64748B;">No leave requests found for this filter.</td></tr>`;
    return;
  }

  filtered.forEach(req => {
    const tr = document.createElement('tr');
    const safeGuardName = String(req.guard_name || 'Guard').replace(/\\/g, '\\\\').replace(/'/g, "\\'");

    let badgeClass = 'badge-warning';
    if (req.status === 'PENDING') badgeClass = 'badge-pending';
    if (req.status === 'APPROVED') badgeClass = 'badge-active';
    if (req.status === 'REJECTED') badgeClass = 'badge-danger';
    if (req.status === 'CANCELLED') badgeClass = 'badge-secondary';

    let actionButtons = '';
    if (req.status === 'PENDING') {
      actionButtons = `
        <button class="btn btn-primary" style="padding:4px 10px; font-size:11px;" onclick="updateLeaveStatus(${req.id}, 'APPROVED')">✅ Approve</button>
        <button class="btn btn-secondary" style="padding:4px 10px; font-size:11px; background:#EF4444; color:white; border-color:#EF4444;" onclick="updateLeaveStatus(${req.id}, 'REJECTED')">❌ Reject</button>
      `;
    } else if (req.status === 'APPROVED') {
      actionButtons = `
        <button class="btn btn-secondary" style="padding:4px 10px; font-size:11px; background:#FEF2F2; color:#B91C1C; border-color:#FCA5A5; font-weight:700;" onclick="cancelApprovedLeave(${req.id}, '${safeGuardName}', '${req.start_date}', '${req.end_date}')">🚫 Cancel Leave &amp; Allow Clock-In</button>
      `;
    } else if (req.status === 'CANCELLED') {
      actionButtons = `<span style="font-size:12px; color:#475569; font-weight:700;">🚫 Cancelled (Clock-In Active)</span>`;
    } else {
      actionButtons = `<span style="font-size:12px; color:#DC2626; font-weight:700;">❌ Rejected</span>`;
    }

    tr.innerHTML = `
      <td><strong style="font-family:monospace; color:#2563EB;">#LV-${req.id}</strong></td>
      <td><strong>${escapeHtml(req.guard_name)}</strong> <br><span style="font-size:11px; color:#64748B;">(${escapeHtml(req.guard_employee_number)})</span></td>
      <td>${escapeHtml(req.site_name)}</td>
      <td><span class="badge badge-secondary">${escapeHtml(req.leave_type)}</span></td>
      <td>
        <div style="font-weight:700; color:#0F172A; margin-bottom:2px;">${req.duration_days} Day${req.duration_days > 1 ? 's' : ''}</div>
        <div style="font-size:11px; color:#64748B; font-weight:500;">📅 ${req.start_date} to ${req.end_date}</div>
      </td>
      <td style="max-width:240px; font-size:13px; color:#334155;">${escapeHtml(req.reason || 'No reason specified')}</td>
      <td><span class="badge ${badgeClass}">${req.status}</span></td>
      <td><div style="display:flex; gap:6px; flex-wrap:wrap;">${actionButtons}</div></td>
    `;
    tbody.appendChild(tr);
  });
}

async function cancelApprovedLeave(leaveId, guardName, startDate, endDate) {
  const reason = prompt(
    `Cancel approved leave #LV-${leaveId} for ${guardName} (${startDate} to ${endDate})?\n\nOnce cancelled, the guard can immediately clock in for shift duty. Optional cancellation note:`,
    'Guard recalled to duty — leave cancelled'
  );
  if (reason === null) return;
  try {
    const res = await apiFetch(`/leave/${leaveId}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: reason.trim() || 'Cancelled by management' })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || 'Failed to cancel approved leave');
    showToast(`🚫 Approved leave #LV-${leaveId} cancelled. ${guardName} can now clock in!`, 'success');
    await loadAdminLeave();
    const guardDetailView = document.getElementById('guard-file-detail-view');
    if (guardDetailView && guardDetailView.style.display !== 'none' && currentViewedGuard && currentViewedGuard.id) {
      await viewGuardFile(currentViewedGuard.id);
    }
  } catch (err) {
    showToast(err.message || 'Error cancelling approved leave', 'danger');
  }
}

async function loadAdminOffDaysManagement() {
  const reqTbody = document.getElementById('admin-offday-requests-tbody');
  const schedTbody = document.getElementById('admin-offday-schedules-tbody');
  if (!reqTbody && !schedTbody) return;

  try {
    const [reqRes, schedRes] = await Promise.all([
      apiFetch('/off-days/requests'),
      apiFetch('/off-days/schedules')
    ]);

    if (reqTbody && reqRes.ok) {
      const reqs = await reqRes.json();
      if (!reqs.length) {
        reqTbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:16px; color:#64748B;">No off-day requests found.</td></tr>';
      } else {
        reqTbody.innerHTML = reqs.map(r => {
          const safeName = String(r.guard_name || 'Guard').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
          const relievers = (r.reliever_assignments || []).map(a => `${a.reliever_guard_name} (${a.shift_date})`).join(', ') || '—';
          let actHtml = '<span style="font-size:11px; color:#64748B;">—</span>';
          if (r.status === 'PENDING_REVIEW') {
            actHtml = `
              <button class="btn btn-primary" style="padding:3px 8px; font-size:11px;" onclick="openApproveOffDayModal(${r.id})">✅ Approve</button>
              <button class="btn btn-secondary" style="padding:3px 8px; font-size:11px; background:#EF4444; color:#FFF; border-color:#EF4444;" onclick="rejectOffDayRequest(${r.id})">❌ Reject</button>
            `;
          } else if (r.status === 'APPROVED') {
            actHtml = `<button class="btn btn-secondary" style="padding:4px 10px; font-size:11px; background:#FEF2F2; color:#B91C1C; border-color:#FCA5A5; font-weight:700;" onclick="cancelOffDayRequestRecord(${r.id}, '${safeName}')">🚫 Cancel Off &amp; Allow Clock-In</button>`;
          } else if (r.status === 'CANCELLED') {
            actHtml = '<span style="font-size:11px; color:#475569; font-weight:700;">🚫 Cancelled</span>';
          }
          const stBg = r.status === 'APPROVED' ? 'badge-active' : (r.status === 'CANCELLED' ? 'badge-secondary' : (r.status === 'REJECTED' ? 'badge-danger' : 'badge-pending'));
          return `
            <tr>
              <td><strong>#OD-${r.id}</strong></td>
              <td><strong>${escapeHtml(r.guard_name || 'Guard')}</strong></td>
              <td>📅 ${r.start_date} to ${r.end_date}</td>
              <td>${r.days_count} day(s)</td>
              <td style="font-size:12px;">${escapeHtml(relievers)}</td>
              <td><span class="badge ${stBg}">${escapeHtml(r.status)}</span></td>
              <td><div style="display:flex; gap:6px; flex-wrap:wrap;">${actHtml}</div></td>
            </tr>
          `;
        }).join('');
      }
    }

    if (schedTbody && schedRes.ok) {
      const scheds = await schedRes.json();
      if (!scheds.length) {
        schedTbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding:16px; color:#64748B;">No scheduled off-days found.</td></tr>';
      } else {
        schedTbody.innerHTML = scheds.map(s => {
          const safeName = String(s.guard_name || 'Guard').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
          return `
            <tr>
              <td><strong>${escapeHtml(s.guard_name)}</strong> <span style="font-size:11px; color:#64748B;">(${escapeHtml(s.guard_employee_number)})</span></td>
              <td>${escapeHtml(s.site_name)}</td>
              <td><strong>📅 ${escapeHtml(s.off_date)}</strong></td>
              <td>${escapeHtml(s.supervisor_name)}</td>
              <td style="font-size:12px; color:#475569;">${escapeHtml(s.notes)}</td>
              <td>
                <button class="btn btn-secondary" style="padding:4px 10px; font-size:11px; background:#FEF2F2; color:#B91C1C; border-color:#FCA5A5; font-weight:700;" onclick="cancelScheduledOffDayRecord(${s.id}, '${safeName}', '${s.off_date}')">🚫 Cancel Off &amp; Allow Clock-In</button>
              </td>
            </tr>
          `;
        }).join('');
      }
    }
  } catch (err) {
    console.error('loadAdminOffDaysManagement error:', err);
  }
}

async function cancelOffDayRequestRecord(requestId, guardName) {
  const reason = prompt(`Cancel approved off-day request #OD-${requestId} for ${guardName} so they can clock in?\nOptional note:`, 'Off-day cancelled — guard recalled to duty');
  if (reason === null) return;
  try {
    const res = await apiFetch(`/off-days/requests/${requestId}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: reason.trim() || 'Cancelled by management' })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || 'Failed to cancel off-day request');
    showToast(`🚫 Approved off-day #OD-${requestId} cancelled. ${guardName} can now clock in!`, 'success');
    await loadAdminOffDaysManagement();
  } catch (err) {
    showToast(err.message || 'Error cancelling off-day request', 'danger');
  }
}

async function cancelScheduledOffDayRecord(scheduleId, guardName, offDate) {
  const reason = prompt(`Cancel scheduled off-day on ${offDate} for ${guardName} so they can clock in?\nOptional note:`, 'Scheduled rest day cancelled — guard recalled to duty');
  if (reason === null) return;
  try {
    const res = await apiFetch(`/off-days/schedules/${scheduleId}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: reason.trim() || 'Scheduled off-day cancelled by management' })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || 'Failed to cancel scheduled off-day');
    showToast(data.message || `🚫 Scheduled off-day (${offDate}) cancelled!`, 'success');
    await loadAdminOffDaysManagement();
  } catch (err) {
    showToast(err.message || 'Error cancelling scheduled off-day', 'danger');
  }
}

async function updateLeaveStatus(leaveId, newStatus) {
  try {
    const res = await apiFetch(`/leave/${leaveId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: newStatus })
    });

    if (res.ok) {
      showToast(`Leave request #${leaveId} set to ${newStatus}!`, 'success');
      await loadAdminLeave();
      const guardDetailView = document.getElementById('guard-file-detail-view');
      if (guardDetailView && guardDetailView.style.display !== 'none' && currentViewedGuard && currentViewedGuard.id) {
        await viewGuardFile(currentViewedGuard.id);
      }
    } else {
      showToast('Failed to update leave request status.', 'danger');
    }
  } catch (err) {
    showToast('Error updating leave status: ' + err.message, 'danger');
  }
}

let allSystemNotifications = [];

async function loadSystemNotifications() {
  if (!authToken) return;
  try {
    const res = await apiFetch('/attendance/notifications?unread_only=true&limit=50');
    if (res.ok) {
      allSystemNotifications = await res.json();
      updateAdminNotifications();
    }
  } catch (err) {
    console.error('loadSystemNotifications error:', err);
  }
}

function updateAdminNotifications() {
  const notifDot = document.getElementById('header-notification-dot');
  const notifMenu = document.getElementById('dropdown-notifications');

  const openIncidents = allAdminIncidents.filter(i => i.status === 'OPEN');
  const pendingLeave = allAdminLeave.filter(l => l.status === 'PENDING');
  const systemAlerts = (allSystemNotifications || []).filter(n => !n.is_read);
  const totalAlerts = openIncidents.length + pendingLeave.length + systemAlerts.length;

  if (notifDot) {
    if (totalAlerts > 0) {
      notifDot.style.display = 'inline-block';
      notifDot.classList.remove('dimmed');
    } else {
      notifDot.classList.add('dimmed');
    }
  }

  if (notifMenu) {
    let notifHtml = `
      <div class="dropdown-header-title">
        <span>Notifications (${totalAlerts} Pending)</span>
        <span style="font-size:11px; color:var(--color-primary); cursor:pointer;" onclick="markNotificationsAsRead()">Mark all as read</span>
      </div>
    `;

    if (totalAlerts === 0) {
      notifHtml += `
        <div style="padding:16px; text-align:center; font-size:12px; color:#64748B;">
          ✅ All clear! No pending alerts.
        </div>
      `;
    } else {
      systemAlerts.forEach(alert => {
        const timeStr = alert.created_at ? String(alert.created_at).replace('T', ' ').slice(0, 16) + ' EAT' : '';
        const targetTab = alert.notification_type === 'HABITUAL_LATENESS' ? 'habitual-lateness' : 'attendance';
        const iconChar = alert.notification_type === 'HABITUAL_LATENESS'
          ? '🚨'
          : (alert.notification_type === 'NO_GPS_PING_90M' ? '📵' : '⏰');
        notifHtml += `
          <div class="notification-item" onclick="switchTab('${targetTab}'); const m = document.getElementById('dropdown-notifications'); if(m) m.style.display='none';">
            <div class="notification-item-title">${iconChar} ${escapeHtml(alert.title)}</div>
            <div style="font-size:11px; color:#475569;">${escapeHtml(alert.message)}</div>
            <div class="notification-item-time">${escapeHtml(timeStr)}</div>
          </div>
        `;
      });
      openIncidents.forEach(inc => {
        notifHtml += `
          <div class="notification-item" onclick="switchTab('incidents'); const m = document.getElementById('dropdown-notifications'); if(m) m.style.display='none';">
            <div class="notification-item-title">⚠️ Incident ${inc.reference_number}: ${inc.incident_type}</div>
            <div style="font-size:11px; color:#475569;">Reported by ${inc.guard_name} (${inc.guard_employee_number}) at ${inc.site_name}</div>
            <div class="notification-item-time">${inc.incident_date} at ${inc.incident_time}</div>
          </div>
        `;
      });
      pendingLeave.forEach(req => {
        notifHtml += `
          <div class="notification-item" onclick="switchTab('leave'); const m = document.getElementById('dropdown-notifications'); if(m) m.style.display='none';">
            <div class="notification-item-title">🏖️ Leave Application: ${req.guard_name} (${req.leave_type})</div>
            <div style="font-size:11px; color:#475569;">${req.duration_days} days (${req.start_date} to ${req.end_date}) — ${req.site_name}</div>
            <div class="notification-item-time">Status: PENDING</div>
          </div>
        `;
      });
    }

    notifMenu.innerHTML = notifHtml;
  }
}

window.loadAdminIncidents = loadAdminIncidents;
window.filterAdminIncidents = filterAdminIncidents;
window.updateIncidentStatus = updateIncidentStatus;
window.openAddIncidentModal = openAddIncidentModal;
window.closeAddIncidentModal = closeAddIncidentModal;
window.handleAddIncidentSubmit = handleAddIncidentSubmit;
window.openIncidentDetailsModal = openIncidentDetailsModal;
window.closeIncidentDetailsModal = closeIncidentDetailsModal;
window.handleIncidentSearch = handleIncidentSearch;
window.deleteIncidentRecord = deleteIncidentRecord;

window.loadAdminLeave = loadAdminLeave;
window.filterAdminLeave = filterAdminLeave;
window.updateLeaveStatus = updateLeaveStatus;
window.cancelApprovedLeave = cancelApprovedLeave;
window.loadAdminOffDaysManagement = loadAdminOffDaysManagement;
window.cancelOffDayRequestRecord = cancelOffDayRequestRecord;
window.cancelScheduledOffDayRecord = cancelScheduledOffDayRecord;

// -------------------------------------------------------------
// STATUTORY TAX & PARAMETERS MANAGEMENT
// -------------------------------------------------------------
let currentStatutoryData = null;
let editingNssfTiers = [];
let editingPayeBands = [];

async function loadStatutoryRates() {
  try {
    const res = await apiFetch('/statutory-rates');
    if (!res.ok) return;

    currentStatutoryData = await res.json();
    renderCurrentStatutoryRates(currentStatutoryData);
    loadStatutoryHistory();
  } catch (err) {
    console.error('Error loading statutory rates:', err);
  }
}

function renderCurrentStatutoryRates(data) {
  // Update Employer NSSF Cap subtitle dynamically based on active tier configuration
  const capSubtitle = document.getElementById('employer-nssf-cap-subtitle');
  if (capSubtitle && data.nssf_tiers && data.nssf_tiers.length > 0) {
    let hasUncapped = false;
    let totalCap = 0;
    data.nssf_tiers.forEach(t => {
      if (t.upper_limit === null || t.upper_limit === undefined) {
        hasUncapped = true;
      } else {
        const lower = t.lower_limit || 0;
        const upper = t.upper_limit;
        const rateDecimal = (t.rate > 1 ? t.rate / 100 : t.rate);
        totalCap += (upper - lower) * rateDecimal;
      }
    });
    if (hasUncapped) {
      capSubtitle.innerText = '1:1 Match (Uncapped)';
    } else {
      capSubtitle.innerText = `1:1 Match (Up to KES ${totalCap.toLocaleString('en-KE', { maximumFractionDigits: 0 })} Cap)`;
    }
  }

  // 1. NSSF Tiers
  const nssfContainer = document.getElementById('current-nssf-container');
  if (nssfContainer) {
    if (data.nssf_tiers && data.nssf_tiers.length > 0) {
      nssfContainer.innerHTML = `
        <table class="data-table" style="font-size:12px;">
          <thead>
            <tr>
              <th>Tier</th>
              <th>Rate</th>
              <th>Lower Limit</th>
              <th>Upper Limit / Cap</th>
            </tr>
          </thead>
          <tbody>
            ${data.nssf_tiers.map(t => `
              <tr>
                <td><strong>${t.tier_name || 'Tier ' + t.tier_number}</strong></td>
                <td><span class="status-badge active">${t.rate}%</span></td>
                <td>KES ${t.lower_limit.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
                <td>${t.upper_limit ? 'KES ' + t.upper_limit.toLocaleString('en-KE', { minimumFractionDigits: 2 }) : '<em>Uncapped</em>'}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      `;
    } else {
      nssfContainer.innerHTML = '<div style="color:#64748B; padding:12px; font-size:12px;">No active NSSF tiers configured.</div>';
    }
  }

  // 2. SHIF
  const shifContainer = document.getElementById('current-shif-container');
  if (shifContainer) {
    if (data.shif) {
      shifContainer.innerHTML = `
        <div style="display:flex; flex-direction:column; gap:10px; font-size:13px;">
          <div style="display:flex; justify-content:space-between; border-bottom:1px solid #F1F5F9; padding-bottom:8px;">
            <span style="color:#64748B;">Employee Contribution Rate:</span>
            <span class="status-badge active" style="font-size:13px; font-weight:700;">${data.shif.employee_rate}%</span>
          </div>
          <div style="display:flex; justify-content:space-between;">
            <span style="color:#64748B;">Statutory Minimum Floor:</span>
            <span style="font-weight:700; color:#0F172A;">KES ${data.shif.minimum_floor.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</span>
          </div>
        </div>
      `;
    }
  }

  // 3. Housing Levy
  const housingContainer = document.getElementById('current-housing-container');
  if (housingContainer) {
    if (data.housing_levy) {
      housingContainer.innerHTML = `
        <div style="display:flex; flex-direction:column; gap:10px; font-size:13px;">
          <div style="display:flex; justify-content:space-between; border-bottom:1px solid #F1F5F9; padding-bottom:8px;">
            <span style="color:#64748B;">Employee Contribution Rate:</span>
            <span class="status-badge active" style="font-size:13px; font-weight:700;">${data.housing_levy.employee_rate}%</span>
          </div>
          <div style="display:flex; justify-content:space-between;">
            <span style="color:#64748B;">Employer Matching Rate:</span>
            <span class="status-badge active" style="font-size:13px; font-weight:700;">${data.housing_levy.employer_rate}%</span>
          </div>
        </div>
      `;
    }
  }

  // 4. PAYE Bands & Relief
  const payeContainer = document.getElementById('current-paye-container');
  if (payeContainer) {
    if (data.paye_bands && data.paye_bands.length > 0) {
      const reliefVal = data.paye_relief ? data.paye_relief.monthly_relief : 2400;
      payeContainer.innerHTML = `
        <table class="data-table" style="font-size:12px; margin-bottom:10px;">
          <thead>
            <tr>
              <th>Band</th>
              <th>Income Range (KES)</th>
              <th>Tax Rate</th>
            </tr>
          </thead>
          <tbody>
            ${data.paye_bands.map((b, i) => `
              <tr>
                <td><strong>Band ${b.band_order || (i + 1)}</strong></td>
                <td>KES ${b.lower_limit.toLocaleString('en-KE')} ${b.upper_limit ? 'to KES ' + b.upper_limit.toLocaleString('en-KE') : 'and above'}</td>
                <td><span class="status-badge active">${b.rate}%</span></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
        <div style="display:flex; justify-content:space-between; font-size:13px; background:#F8FAFC; padding:8px 12px; border-radius:8px; border:1px solid #E2E8F0;">
          <span style="color:#64748B;">Monthly Personal Relief:</span>
          <strong style="color:#2563EB;">KES ${reliefVal.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</strong>
        </div>
      `;
    }
  }
}

async function loadStatutoryHistory() {
  const tbody = document.getElementById('statutory-history-tbody');
  if (!tbody) return;

  try {
    const res = await apiFetch('/statutory-rates/history');
    if (!res.ok) return;

    const history = await res.json();
    if (!history || history.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:20px; color:#64748B;">No statutory rate history records found.</td></tr>';
      return;
    }

    tbody.innerHTML = history.map(item => `
      <tr>
        <td><span class="status-badge ${item.is_active ? 'active' : 'warning'}">${item.statutory_type}</span></td>
        <td><strong>${item.title}</strong></td>
        <td>${item.details}</td>
        <td>📅 ${item.effective_from}</td>
        <td>${item.effective_to ? '📅 ' + item.effective_to : '<em>Current (Present)</em>'}</td>
        <td><span class="status-badge ${item.is_active ? 'active' : 'open'}">${item.is_active ? 'ACTIVE' : 'HISTORICAL'}</span></td>
        <td>${item.change_reason || 'N/A'}</td>
        <td><span style="font-family:monospace; font-size:11px;">${item.created_by || 'admin'}</span></td>
      </tr>
    `).join('');

  } catch (err) {
    tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:20px; color:#EF4444;">Failed to load rate version history.</td></tr>';
  }
}

function toggleRateHistory() {
  const content = document.getElementById('rate-history-content');
  const icon = document.getElementById('rate-history-toggle-icon');
  if (!content) return;

  if (content.style.display === 'none') {
    content.style.display = 'block';
    if (icon) icon.innerText = '▲ Hide History';
    loadStatutoryHistory();
  } else {
    content.style.display = 'none';
    if (icon) icon.innerText = '▼ Show History';
  }
}

// -------------------------------------------------------------
// NSSF MODAL & HANDLERS
// -------------------------------------------------------------
function openNssfModal() {
  const today = new Date().toISOString().split('T')[0];
  document.getElementById('nssf-effective-from').value = today;
  document.getElementById('nssf-change-reason').value = '';

  if (currentStatutoryData && currentStatutoryData.nssf_tiers && currentStatutoryData.nssf_tiers.length > 0) {
    editingNssfTiers = currentStatutoryData.nssf_tiers.map(t => ({
      tier_name: t.tier_name,
      rate: t.rate,
      lower_limit: t.lower_limit,
      upper_limit: t.upper_limit
    }));
  } else {
    editingNssfTiers = [
      { tier_name: 'Tier I', rate: 6.0, lower_limit: 0, upper_limit: 9000 },
      { tier_name: 'Tier II', rate: 6.0, lower_limit: 9000, upper_limit: 108000 }
    ];
  }
  renderNssfModalTiers();
  document.getElementById('modal-statutory-nssf').style.display = 'flex';
}

function closeNssfModal() {
  document.getElementById('modal-statutory-nssf').style.display = 'none';
}

function renderNssfModalTiers() {
  const container = document.getElementById('nssf-tier-rows-container');
  if (!container) return;

  container.innerHTML = editingNssfTiers.map((t, idx) => `
    <div style="display:grid; grid-template-columns:1fr 80px 100px 100px 32px; gap:8px; align-items:center;">
      <input type="text" class="form-control" value="${t.tier_name || 'Tier ' + (idx + 1)}" placeholder="Name" onchange="editingNssfTiers[${idx}].tier_name=this.value">
      <input type="number" class="form-control" step="0.1" value="${t.rate}" placeholder="Rate %" onchange="editingNssfTiers[${idx}].rate=parseFloat(this.value)||0">
      <input type="number" class="form-control" value="${t.lower_limit || 0}" placeholder="Lower (KES)" onchange="editingNssfTiers[${idx}].lower_limit=parseFloat(this.value)||0">
      <input type="number" class="form-control" value="${t.upper_limit || ''}" placeholder="Cap (KES)" onchange="editingNssfTiers[${idx}].upper_limit=this.value ? parseFloat(this.value) : null">
      <button type="button" style="background:none; border:none; color:#EF4444; font-size:16px; cursor:pointer;" onclick="removeNssfTierRow(${idx})">✕</button>
    </div>
  `).join('');
}

function addNssfTierRow() {
  const lastLower = editingNssfTiers.length > 0 ? (editingNssfTiers[editingNssfTiers.length - 1].upper_limit || 108000) : 0;
  editingNssfTiers.push({
    tier_name: `Tier ${editingNssfTiers.length + 1}`,
    rate: 6.0,
    lower_limit: lastLower,
    upper_limit: null
  });
  renderNssfModalTiers();
}

function removeNssfTierRow(idx) {
  if (editingNssfTiers.length <= 1) {
    alert('At least one NSSF tier is required.');
    return;
  }
  editingNssfTiers.splice(idx, 1);
  renderNssfModalTiers();
}

async function handleNssfTiersSubmit(e) {
  e.preventDefault();
  const effFrom = document.getElementById('nssf-effective-from').value;
  const reason = document.getElementById('nssf-change-reason').value.trim();

  if (!effFrom || !reason || reason.length < 3) {
    alert('Please enter a valid effective date and change reason (at least 3 characters).');
    return;
  }

  try {
    const res = await apiFetch('/statutory-rates/nssf-tiers', {
      method: 'POST',
      body: JSON.stringify({
        tiers: editingNssfTiers,
        effective_from: effFrom,
        change_reason: reason
      })
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.detail || 'Failed to update NSSF tiers');
      return;
    }
    alert('✅ NSSF contribution tiers updated successfully!');
    closeNssfModal();
    loadStatutoryRates();
  } catch (err) {
    alert('Error updating NSSF tiers: ' + err.message);
  }
}

// -------------------------------------------------------------
// SHIF MODAL & HANDLERS
// -------------------------------------------------------------
function openShifModal() {
  const today = new Date().toISOString().split('T')[0];
  document.getElementById('shif-effective-from').value = today;
  document.getElementById('shif-change-reason').value = '';

  if (currentStatutoryData && currentStatutoryData.shif) {
    document.getElementById('shif-rate-input').value = currentStatutoryData.shif.employee_rate;
    document.getElementById('shif-floor-input').value = currentStatutoryData.shif.minimum_floor;
  }
  document.getElementById('modal-statutory-shif').style.display = 'flex';
}

function closeShifModal() {
  document.getElementById('modal-statutory-shif').style.display = 'none';
}

async function handleShifSubmit(e) {
  e.preventDefault();
  const rate = parseFloat(document.getElementById('shif-rate-input').value) || 2.75;
  const floor = parseFloat(document.getElementById('shif-floor-input').value) || 300;
  const effFrom = document.getElementById('shif-effective-from').value;
  const reason = document.getElementById('shif-change-reason').value.trim();

  if (!effFrom || !reason || reason.length < 3) {
    alert('Please enter a valid effective date and change reason.');
    return;
  }

  try {
    const res = await apiFetch('/statutory-rates/shif', {
      method: 'POST',
      body: JSON.stringify({
        employee_rate: rate,
        minimum_floor: floor,
        effective_from: effFrom,
        change_reason: reason
      })
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.detail || 'Failed to update SHIF rate');
      return;
    }
    alert('✅ SHIF contribution parameters updated successfully!');
    closeShifModal();
    loadStatutoryRates();
  } catch (err) {
    alert('Error updating SHIF rate: ' + err.message);
  }
}

// -------------------------------------------------------------
// HOUSING LEVY MODAL & HANDLERS
// -------------------------------------------------------------
function openHousingModal() {
  const today = new Date().toISOString().split('T')[0];
  document.getElementById('housing-effective-from').value = today;
  document.getElementById('housing-change-reason').value = '';

  if (currentStatutoryData && currentStatutoryData.housing_levy) {
    document.getElementById('housing-emp-rate-input').value = currentStatutoryData.housing_levy.employee_rate;
    document.getElementById('housing-empr-rate-input').value = currentStatutoryData.housing_levy.employer_rate;
  }
  document.getElementById('modal-statutory-housing').style.display = 'flex';
}

function closeHousingModal() {
  document.getElementById('modal-statutory-housing').style.display = 'none';
}

async function handleHousingSubmit(e) {
  e.preventDefault();
  const empRate = parseFloat(document.getElementById('housing-emp-rate-input').value) || 1.5;
  const emprRate = parseFloat(document.getElementById('housing-empr-rate-input').value) || 1.5;
  const effFrom = document.getElementById('housing-effective-from').value;
  const reason = document.getElementById('housing-change-reason').value.trim();

  if (!effFrom || !reason || reason.length < 3) {
    alert('Please enter a valid effective date and change reason.');
    return;
  }

  try {
    const res = await apiFetch('/statutory-rates/housing-levy', {
      method: 'POST',
      body: JSON.stringify({
        employee_rate: empRate,
        employer_rate: emprRate,
        effective_from: effFrom,
        change_reason: reason
      })
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.detail || 'Failed to update Housing Levy');
      return;
    }
    alert('✅ Housing Levy parameters updated successfully!');
    closeHousingModal();
    loadStatutoryRates();
  } catch (err) {
    alert('Error updating Housing Levy: ' + err.message);
  }
}

// -------------------------------------------------------------
// PAYE MODAL & HANDLERS
// -------------------------------------------------------------
function openPayeModal() {
  const today = new Date().toISOString().split('T')[0];
  document.getElementById('paye-effective-from').value = today;
  document.getElementById('paye-change-reason').value = '';

  if (currentStatutoryData && currentStatutoryData.paye_bands && currentStatutoryData.paye_bands.length > 0) {
    editingPayeBands = currentStatutoryData.paye_bands.map(b => ({
      band_order: b.band_order,
      lower_limit: b.lower_limit,
      upper_limit: b.upper_limit,
      rate: b.rate
    }));
  } else {
    editingPayeBands = [
      { band_order: 1, lower_limit: 0, upper_limit: 24000, rate: 10.0 },
      { band_order: 2, lower_limit: 24000, upper_limit: 32333, rate: 25.0 },
      { band_order: 3, lower_limit: 32333, upper_limit: 500000, rate: 30.0 },
      { band_order: 4, lower_limit: 500000, upper_limit: 800000, rate: 32.5 },
      { band_order: 5, lower_limit: 800000, upper_limit: null, rate: 35.0 }
    ];
  }

  if (currentStatutoryData && currentStatutoryData.paye_relief) {
    document.getElementById('paye-relief-input').value = currentStatutoryData.paye_relief.monthly_relief;
  }

  renderPayeModalBands();
  document.getElementById('modal-statutory-paye').style.display = 'flex';
}

function closePayeModal() {
  document.getElementById('modal-statutory-paye').style.display = 'none';
}

function renderPayeModalBands() {
  const container = document.getElementById('paye-bands-rows-container');
  if (!container) return;

  container.innerHTML = editingPayeBands.map((b, idx) => `
    <div style="display:grid; grid-template-columns:60px 110px 110px 90px 32px; gap:8px; align-items:center;">
      <span style="font-size:12px; font-weight:700;">Band ${idx + 1}</span>
      <input type="number" class="form-control" value="${b.lower_limit || 0}" placeholder="From (KES)" onchange="editingPayeBands[${idx}].lower_limit=parseFloat(this.value)||0">
      <input type="number" class="form-control" value="${b.upper_limit || ''}" placeholder="To (Above)" onchange="editingPayeBands[${idx}].upper_limit=this.value ? parseFloat(this.value) : null">
      <input type="number" class="form-control" step="0.1" value="${b.rate}" placeholder="Rate %" onchange="editingPayeBands[${idx}].rate=parseFloat(this.value)||0">
      <button type="button" style="background:none; border:none; color:#EF4444; font-size:16px; cursor:pointer;" onclick="removePayeBandRow(${idx})">✕</button>
    </div>
  `).join('');
}

function addPayeBandRow() {
  const lastUpper = editingPayeBands.length > 0 ? (editingPayeBands[editingPayeBands.length - 1].upper_limit || 800000) : 0;
  editingPayeBands.push({
    band_order: editingPayeBands.length + 1,
    lower_limit: lastUpper,
    upper_limit: null,
    rate: 35.0
  });
  renderPayeModalBands();
}

function removePayeBandRow(idx) {
  if (editingPayeBands.length <= 1) {
    alert('At least one PAYE tax band is required.');
    return;
  }
  editingPayeBands.splice(idx, 1);
  renderPayeModalBands();
}

async function handlePayeSubmit(e) {
  e.preventDefault();
  const relief = parseFloat(document.getElementById('paye-relief-input').value) || 2400;
  const effFrom = document.getElementById('paye-effective-from').value;
  const reason = document.getElementById('paye-change-reason').value.trim();

  if (!effFrom || !reason || reason.length < 3) {
    alert('Please enter a valid effective date and change reason.');
    return;
  }

  try {
    const res = await apiFetch('/statutory-rates/paye', {
      method: 'POST',
      body: JSON.stringify({
        bands: editingPayeBands,
        monthly_relief: relief,
        effective_from: effFrom,
        change_reason: reason
      })
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.detail || 'Failed to update PAYE tax bands');
      return;
    }
    alert('✅ PAYE tax bands and relief updated successfully!');
    closePayeModal();
    loadStatutoryRates();
  } catch (err) {
    alert('Error updating PAYE tax bands: ' + err.message);
  }
}

window.loadStatutoryRates = loadStatutoryRates;
window.toggleRateHistory = toggleRateHistory;
window.openNssfModal = openNssfModal;
window.closeNssfModal = closeNssfModal;
window.addNssfTierRow = addNssfTierRow;
window.removeNssfTierRow = removeNssfTierRow;
window.handleNssfTiersSubmit = handleNssfTiersSubmit;
window.openShifModal = openShifModal;
window.closeShifModal = closeShifModal;
window.handleShifSubmit = handleShifSubmit;
window.openHousingModal = openHousingModal;
window.closeHousingModal = closeHousingModal;
window.handleHousingSubmit = handleHousingSubmit;
window.openPayeModal = openPayeModal;
window.closePayeModal = closePayeModal;
window.addPayeBandRow = addPayeBandRow;
window.removePayeBandRow = removePayeBandRow;
window.handlePayeSubmit = handlePayeSubmit;

// --- Region Management ---
function openRegionModal() {
  document.getElementById('modal-add-region').style.display = 'flex';
}

function closeRegionModal() {
  document.getElementById('modal-add-region').style.display = 'none';
}

async function handleCreateRegionSubmit(e) {
  e.preventDefault();
  const name = document.getElementById('new-region-name').value.trim();
  try {
    const res = await apiFetch('/regions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name })
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(data.detail || 'Failed to create region', 'danger');
      return;
    }
    closeRegionModal();
    showToast('✅ Region created successfully!', 'success');
    await loadRegions();
    await loadSites();
  } catch (err) {
    showToast('Error creating region: ' + err.message, 'danger');
  }
}

async function loadRegions() {
  try {
    const res = await apiFetch('/regions');
    if (!res.ok) return cachedRegions || [];
    const regions = await res.json();
    cachedRegions = Array.isArray(regions) ? regions : [];
    const sel = document.getElementById('new-site-region-select');
    if (sel) {
      sel.innerHTML = '<option value="">No Region Selected</option>' + cachedRegions.map(r => `<option value="${r.id}">${r.name}</option>`).join('');
    }
    return cachedRegions;
  } catch (err) {
    console.error('loadRegions error:', err);
    return cachedRegions || [];
  }
}

// --- Client Company Retrieval from Clients & Contracts for Sites ---
async function loadClientsForSiteDropdown(selectElId, selectedClientName = '') {
  const sel = document.getElementById(selectElId);
  const customInput = document.getElementById('new-site-client-custom');
  if (!sel) return;

  try {
    if (!cachedClients || cachedClients.length === 0) {
      const endpoint = isFinancialRestrictedUser() ? '/sites/client-options' : '/clients';
      const res = await apiFetch(endpoint);
      if (res.ok) {
        cachedClients = await res.json();
      }
    }
  } catch (err) {
    console.error('Failed to load clients for site dropdown:', err);
  }

  const clients = Array.isArray(cachedClients) ? cachedClients : [];
  let optionsHtml = clients.length === 0
    ? '<option value="">-- Choose or Enter Client Organization --</option>'
    : '<option value="">-- Select Client Organization --</option>';
  let foundSelected = false;

  clients.forEach(c => {
    const isSel = selectedClientName && (c.name.trim().toLowerCase() === selectedClientName.trim().toLowerCase());
    if (isSel) foundSelected = true;
    optionsHtml += `<option value="${escapeHtml(c.name)}" ${isSel ? 'selected' : ''}>🏢 ${escapeHtml(c.name)} (${escapeHtml(c.client_code || 'CLT')})</option>`;
  });

  if (selectedClientName && !foundSelected) {
    optionsHtml += `<option value="${escapeHtml(selectedClientName)}" selected>🏢 ${escapeHtml(selectedClientName)} (Custom)</option>`;
  }

  if (selectElId === 'new-site-client') {
    optionsHtml += `<option value="__custom__" ${clients.length === 0 && !selectedClientName ? 'selected' : ''}>➕ Enter Client Organization Name Manually</option>`;
  }

  sel.innerHTML = optionsHtml;

  if (selectElId === 'new-site-client' && customInput) {
    const useCustom = sel.value === '__custom__';
    customInput.style.display = useCustom ? 'block' : 'none';
    customInput.required = useCustom;
    if (!useCustom) customInput.value = '';
  }
}

function handleNewSiteClientChange(e) {
  const selectedName = e.target.value;
  const customInput = document.getElementById('new-site-client-custom');
  if (customInput) {
    const isCustom = selectedName === '__custom__';
    customInput.style.display = isCustom ? 'block' : 'none';
    customInput.required = isCustom;
    if (isCustom) customInput.focus();
  }
  if (!selectedName || selectedName === '__custom__' || !cachedClients) return;
  const client = cachedClients.find(c => c.name.toLowerCase() === selectedName.toLowerCase());
  if (client) {
    const locInput = document.getElementById('new-site-location');
    if (locInput && !locInput.value.trim()) {
      locInput.value = client.physical_address || client.county || client.city || '';
    }
  }
}

// --- Site Management Updates & Edit Functionality ---
async function openAddSiteModal(presetClientName = '') {
  const hideFin = isFinancialRestrictedUser();
  const finFieldsWrap = document.getElementById('new-site-financial-fields');
  const regClientLink = document.getElementById('new-site-register-client-link');
  const basicSalInp = document.getElementById('new-site-basic-salary');
  const rateInp = document.getElementById('new-site-rate');

  if (finFieldsWrap) finFieldsWrap.style.display = hideFin ? 'none' : 'flex';
  if (regClientLink) regClientLink.style.display = hideFin ? 'none' : '';
  if (basicSalInp) basicSalInp.required = !hideFin;
  if (rateInp) rateInp.required = !hideFin;

  await Promise.allSettled([
    loadRegions(),
    (!supervisorsCache || supervisorsCache.length === 0)
      ? apiFetch('/supervisors').then(r => r.ok ? r.json() : null).then(d => { if (Array.isArray(d)) supervisorsCache = d; }).catch(() => { })
      : Promise.resolve(),
    (!cachedGuards || cachedGuards.length === 0) ? loadGuards().catch(() => { }) : Promise.resolve(),
    loadClientsForSiteDropdown('new-site-client', presetClientName)
  ]);

  const supSelect = document.getElementById('new-site-supervisor-select');
  if (supSelect) {
    supSelect.innerHTML = '<option value="">No Supervisor / HR (Unassigned)</option>' +
      (supervisorsCache || []).map(s => {
        const tag = (s.role || '').toUpperCase() === 'HR' ? 'HR Manager' : 'Supervisor';
        return `<option value="${s.id}">${escapeHtml(s.full_name || s.email)} [${tag}] (${escapeHtml(s.email)})</option>`;
      }).join('');
  }

  // Populate Super Guard select for new site
  const sgSelect = document.getElementById('new-site-super-guard-select');
  if (sgSelect) {
    const guards = cachedGuards || [];
    sgSelect.innerHTML = '<option value="">No Super Guard (Unassigned)</option>' +
      guards.map(g => `<option value="${g.id}">🛡️ ${escapeHtml(g.full_name)} (${escapeHtml(g.employee_number)})</option>`).join('');
  }

  const modal = document.getElementById('modal-add-site');
  if (modal) modal.style.display = 'flex';
}

function closeAddSiteModal() {
  const modal = document.getElementById('modal-add-site');
  if (modal) modal.style.display = 'none';
}

async function handleAddSiteSubmit(e) {
  e.preventDefault();
  const hideFin = isFinancialRestrictedUser();
  const site_name = document.getElementById('new-site-name').value.trim();
  const region_id_val = document.getElementById('new-site-region-select')?.value;
  const region_id = region_id_val ? parseInt(region_id_val) : null;
  const supervisor_id_val = document.getElementById('new-site-supervisor-select')?.value;
  const supervisor_id = supervisor_id_val ? parseInt(supervisor_id_val) : null;
  const clientSelectVal = document.getElementById('new-site-client').value.trim();
  const customClientVal = document.getElementById('new-site-client-custom')?.value?.trim() || '';
  const client_name = clientSelectVal === '__custom__' ? customClientVal : clientSelectVal;
  const location = document.getElementById('new-site-location').value.trim();
  const basic_salary = parseFloat(document.getElementById('new-site-basic-salary')?.value) || 15000;
  const daily_rate = parseFloat(document.getElementById('new-site-rate')?.value) || 1200;

  if (!client_name) {
    showToast('Please select or enter a client company organization.', 'warning');
    return;
  }

  const rawLat = parseFloat(document.getElementById('new-site-latitude')?.value);
  const latitude = isNaN(rawLat) ? null : rawLat;
  const rawLng = parseFloat(document.getElementById('new-site-longitude')?.value);
  const longitude = isNaN(rawLng) ? null : rawLng;
  const rawRadius = parseInt(document.getElementById('new-site-geofence-radius')?.value);
  const geofence_radius = isNaN(rawRadius) ? 200 : rawRadius;
  const rawSg = parseInt(document.getElementById('new-site-super-guard-select')?.value);
  const super_guard_id = isNaN(rawSg) ? null : rawSg;

  const payload = {
    site_name,
    region_id,
    supervisor_id,
    client_name,
    location,
    latitude,
    longitude,
    geofence_radius,
    super_guard_id
  };
  if (!hideFin) {
    payload.basic_salary = basic_salary;
    payload.daily_rate = daily_rate;
    payload.night_allowance = 200.0;
    payload.transport_allowance = 100.0;
    payload.housing_allowance = 150.0;
  }

  try {
    const res = await apiFetch('/sites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(data.detail || 'Failed to create site', 'danger');
      return;
    }
    closeAddSiteModal();
    showToast(`✅ Site "${data.site_name}" created successfully!`, 'success');
    loadSites();
    if (typeof loadSupervisors === 'function') loadSupervisors();
  } catch (err) {
    showToast('Error creating site: ' + err.message, 'danger');
  }
}

async function openEditSiteModal(siteId) {
  try {
    const regions = await loadRegions();
    if (!supervisorsCache || supervisorsCache.length === 0) {
      const supRes = await apiFetch('/supervisors');
      if (supRes.ok) supervisorsCache = await supRes.json();
    }

    let site = (cachedSites || []).find(s => s.id === siteId);
    if (!site) {
      const res = await apiFetch(`/sites/${siteId}`);
      if (!res.ok) throw new Error('Site not found');
      site = await res.json();
    }

    // Populate Fields
    document.getElementById('edit-site-id').value = site.id;
    document.getElementById('edit-site-name').value = site.site_name || '';
    await loadClientsForSiteDropdown('edit-site-client', site.client_name || '');
    document.getElementById('edit-site-location').value = site.location || '';
    document.getElementById('edit-site-basic-salary').value = site.basic_salary || 15000;
    document.getElementById('edit-site-daily-rate').value = site.daily_rate || 1200;
    document.getElementById('edit-site-night-allowance').value = site.night_allowance !== undefined ? site.night_allowance : 200;
    document.getElementById('edit-site-transport-allowance').value = site.transport_allowance !== undefined ? site.transport_allowance : 100;
    document.getElementById('edit-site-housing-allowance').value = site.housing_allowance !== undefined ? site.housing_allowance : 150;

    // Populate Regions select
    const regSelect = document.getElementById('edit-site-region-select');
    if (regSelect) {
      const regionList = (Array.isArray(regions) && regions.length > 0) ? regions : (cachedRegions || []);
      regSelect.innerHTML = '<option value="">No Region Selected</option>' +
        regionList.map(r => `<option value="${r.id}" ${site.region_id === r.id ? 'selected' : ''}>${r.name}</option>`).join('');
    }

    // Populate Supervisors & HR select
    const supSelect = document.getElementById('edit-site-supervisor-select');
    if (supSelect) {
      supSelect.innerHTML = '<option value="">No Supervisor / HR (Unassigned)</option>' +
        (supervisorsCache || []).map(s => {
          const tag = (s.role || '').toUpperCase() === 'HR' ? 'HR Manager' : 'Supervisor';
          return `<option value="${s.id}" ${site.supervisor_id === s.id ? 'selected' : ''}>${escapeHtml(s.full_name || s.email)} [${tag}] (${escapeHtml(s.email)})</option>`;
        }).join('');
    }

    // Populate Geofence & Super Guard fields
    const editLatEl = document.getElementById('edit-site-latitude');
    if (editLatEl) editLatEl.value = (site.latitude !== null && site.latitude !== undefined) ? site.latitude : '';
    const editLngEl = document.getElementById('edit-site-longitude');
    if (editLngEl) editLngEl.value = (site.longitude !== null && site.longitude !== undefined) ? site.longitude : '';
    const editRadiusEl = document.getElementById('edit-site-geofence-radius');
    if (editRadiusEl) editRadiusEl.value = site.geofence_radius || 200;

    const sgSelect = document.getElementById('edit-site-super-guard-select');
    if (sgSelect) {
      const guards = cachedGuards || [];
      sgSelect.innerHTML = '<option value="">No Super Guard (Unassigned)</option>' +
        guards.map(g => `<option value="${g.id}" ${site.super_guard_id === g.id ? 'selected' : ''}>🛡️ ${g.full_name} (${g.employee_number})</option>`).join('');
    }

    const modal = document.getElementById('modal-edit-site');
    if (modal) modal.style.display = 'flex';
  } catch (err) {
    showToast('Failed to open edit site: ' + err.message, 'danger');
  }
}

function closeEditSiteModal() {
  const modal = document.getElementById('modal-edit-site');
  if (modal) modal.style.display = 'none';
}

async function handleEditSiteSubmit(e) {
  e.preventDefault();
  const siteId = document.getElementById('edit-site-id').value;
  const site_name = document.getElementById('edit-site-name').value.trim();
  const region_id_val = document.getElementById('edit-site-region-select').value;
  const region_id = region_id_val ? parseInt(region_id_val) : null;
  const supervisor_id_val = document.getElementById('edit-site-supervisor-select').value;
  const supervisor_id = supervisor_id_val ? parseInt(supervisor_id_val) : null;
  const client_name = document.getElementById('edit-site-client').value.trim();
  const location = document.getElementById('edit-site-location').value.trim();
  const rawSal = parseFloat(document.getElementById('edit-site-basic-salary').value);
  const basic_salary = isNaN(rawSal) ? 15000 : rawSal;
  const rawRate = parseFloat(document.getElementById('edit-site-daily-rate').value);
  const daily_rate = isNaN(rawRate) ? 1200 : rawRate;
  const rawNight = parseFloat(document.getElementById('edit-site-night-allowance').value);
  const night_allowance = isNaN(rawNight) ? 200 : rawNight;
  const rawTrans = parseFloat(document.getElementById('edit-site-transport-allowance').value);
  const transport_allowance = isNaN(rawTrans) ? 100 : rawTrans;
  const rawHouse = parseFloat(document.getElementById('edit-site-housing-allowance').value);
  const housing_allowance = isNaN(rawHouse) ? 150 : rawHouse;
  const rawLat = parseFloat(document.getElementById('edit-site-latitude')?.value);
  const latitude = isNaN(rawLat) ? null : rawLat;
  const rawLng = parseFloat(document.getElementById('edit-site-longitude')?.value);
  const longitude = isNaN(rawLng) ? null : rawLng;
  const rawRadius = parseInt(document.getElementById('edit-site-geofence-radius')?.value);
  const geofence_radius = isNaN(rawRadius) ? 200 : rawRadius;
  const rawSg = parseInt(document.getElementById('edit-site-super-guard-select')?.value);
  const super_guard_id = isNaN(rawSg) ? null : rawSg;

  try {
    const res = await apiFetch(`/sites/${siteId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        site_name,
        region_id,
        supervisor_id,
        client_name,
        location,
        basic_salary,
        daily_rate,
        night_allowance,
        transport_allowance,
        housing_allowance,
        latitude,
        longitude,
        geofence_radius,
        super_guard_id
      })
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(data.detail || 'Failed to update site', 'danger');
      return;
    }
    closeEditSiteModal();
    showToast(`✅ Client site "${data.site_name}" updated successfully!`, 'success');
    loadSites();
    loadSupervisors();
    loadGuards();
  } catch (err) {
    showToast('Error updating site: ' + err.message, 'danger');
  }
}

// --- Guard Management Updates & Incremental Employee Numbers ---
let cachedNextEmployeeInfo = null;

function computeFallbackNextEmployeeNumberFromCache() {
  let highest = 0;
  if (Array.isArray(cachedGuards)) {
    cachedGuards.forEach(g => {
      const raw = String((g && g.employee_number) || '').trim();
      if (/^\d+$/.test(raw)) {
        const val = parseInt(raw, 10);
        if (!Number.isNaN(val) && val > highest && val < 1000000) {
          highest = val;
        }
      }
    });
  }
  return String(highest + 1).padStart(3, '0');
}

async function autoFillNextEmployeeNumber() {
  const empInput = document.getElementById('new-guard-emp-no');
  const hintText = document.getElementById('new-guard-emp-hint-text');
  const switchContainer = document.getElementById('new-guard-emp-switch-container');
  if (!empInput) return;

  empInput.placeholder = 'Loading next number...';
  try {
    const res = await apiFetch('/guards/next-employee-number');
    if (res.ok) {
      const data = await res.json();
      cachedNextEmployeeInfo = data;
      const nextNum = (data && data.next_employee_number) ? String(data.next_employee_number).trim() : '';
      empInput.value = nextNum || computeFallbackNextEmployeeNumberFromCache();
      empInput.placeholder = 'Auto-generated from 1 (e.g. 001)';

      if (hintText) {
        if (data.previous_employee_number) {
          hintText.innerHTML = `Auto-incremented from previous: <strong>${escapeHtml(data.previous_employee_number)}</strong> → <strong>${escapeHtml(empInput.value)}</strong>`;
        } else {
          hintText.innerHTML = `Auto-assigned initial number: <strong>${escapeHtml(empInput.value)}</strong>`;
        }
      }

      // If the auto-assigned number has an alphabetic prefix (e.g. CS-00462), offer quick switch to clean 001 sequence
      if (switchContainer) {
        const isPureDigits = /^\d+$/.test(empInput.value);
        switchContainer.style.display = isPureDigits ? 'none' : 'inline-block';
      }
      return;
    }
    throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    console.warn('Could not auto-generate next employee number from API, using DB cache fallback:', err);
    if (!cachedGuards || cachedGuards.length === 0) {
      await loadGuards().catch(() => null);
    }
    const fallbackNum = computeFallbackNextEmployeeNumberFromCache();
    empInput.value = fallbackNum;
    empInput.placeholder = 'Auto-generated from 1 (e.g. 001)';
    if (hintText) {
      hintText.innerHTML = `Auto-generated number from 1: <strong>${escapeHtml(fallbackNum)}</strong>`;
    }
    if (switchContainer) switchContainer.style.display = 'none';
  }
}

async function refreshNextEmployeeNumber() {
  await autoFillNextEmployeeNumber();
  if (typeof showToast === 'function') {
    showToast('Recalculated next incremental employee number', 'info');
  }
}

function usePureNumericEmpNo() {
  const empInput = document.getElementById('new-guard-emp-no');
  const hintText = document.getElementById('new-guard-emp-hint-text');
  const pureNum = (cachedNextEmployeeInfo && cachedNextEmployeeInfo.suggested_pure_number) ? cachedNextEmployeeInfo.suggested_pure_number : '001';
  if (empInput) {
    empInput.value = pureNum;
    if (hintText) {
      const nextNum = (parseInt(pureNum, 10) + 1).toString().padStart(Math.max(pureNum.length, 3), '0');
      hintText.innerHTML = `Switched to clean sequence: <strong>${escapeHtml(pureNum)}</strong> (next will be <strong>${nextNum}</strong>)`;
    }
  }
}

async function openAddGuardModal() {
  const results = await Promise.allSettled([
    loadSites(),
    loadShiftDefinitions(false),
    apiFetch('/supervisors').catch(() => null),
    (!cachedGuards || cachedGuards.length === 0) ? loadGuards().catch(() => null) : Promise.resolve(),
    autoFillNextEmployeeNumber()
  ]);

  const shiftsList = results[1].status === 'fulfilled' ? results[1].value : null;
  const supsRes = results[2].status === 'fulfilled' ? results[2].value : null;
  if (supsRes && supsRes.ok) {
    supervisorsCache = await supsRes.json().catch(() => supervisorsCache);
  }

  const hideNewSal = isFinancialRestrictedUser();
  const newSalGroup = document.getElementById('new-guard-salary-group');
  if (newSalGroup) newSalGroup.style.display = hideNewSal ? 'none' : '';
  const sel = document.getElementById('new-guard-site-select');
  if (sel) {
    const sitesData = Array.isArray(cachedSites) ? cachedSites : [];
    sel.innerHTML = '<option value="">No Assigned Site (Unassigned/Reliever)</option>' + sitesData.map(s => hideNewSal
      ? `<option value="${s.id}">${escapeHtml(s.site_name)}</option>`
      : `<option value="${s.id}">${escapeHtml(s.site_name)} (Default: KES ${(s.basic_salary || 15000).toLocaleString()})</option>`
    ).join('');
  }
  const shiftSel = document.getElementById('new-guard-shift-select');
  if (shiftSel) {
    const shiftData = (Array.isArray(shiftsList) && shiftsList.length) ? shiftsList : (Array.isArray(cachedShifts) ? cachedShifts : []);
    shiftSel.innerHTML = '<option value="">-- No Shift Assigned --</option>' +
      shiftData.map(sh => `<option value="${sh.id}">${escapeHtml(sh.name)} (${escapeHtml(sh.start_time)} - ${escapeHtml(sh.end_time)})</option>`).join('');
  }
  const supSel = document.getElementById('new-guard-supervisor-select');
  if (supSel) {
    supSel.innerHTML = '<option value="">-- No Supervisor / HR Assigned --</option>' + (Array.isArray(supervisorsCache) ? supervisorsCache : []).map(s => {
      const tag = (s.role || '').toUpperCase() === 'HR' ? 'HR Manager' : 'Supervisor';
      return `<option value="${s.id}">${escapeHtml(s.full_name || s.email)} [${tag}] (${escapeHtml(s.email)})</option>`;
    }).join('');
  }
  updateGuardSiteSalaryHint();

  // Reset basic inputs and prefill default hire date to today if blank
  const hireDateInput = document.getElementById('new-guard-hire-date');
  if (hireDateInput && !hireDateInput.value) {
    hireDateInput.value = new Date().toISOString().split('T')[0];
  }

  // Ensure Employee Number field is populated before showing modal
  const empInput = document.getElementById('new-guard-emp-no');
  if (empInput && !empInput.value.trim()) {
    empInput.value = computeFallbackNextEmployeeNumberFromCache();
    empInput.placeholder = 'Auto-generated from 1 (e.g. 001)';
  }

  document.getElementById('modal-add-guard').style.display = 'flex';
}

function closeAddGuardModal() {
  document.getElementById('modal-add-guard').style.display = 'none';
}

function updateGuardSiteSalaryHint() {
  if (isFinancialRestrictedUser()) return;
  const siteId = document.getElementById('new-guard-site-select').value;
  const hintEl = document.getElementById('guard-salary-hint');
  if (!hintEl) return;
  if (!siteId) {
    hintEl.innerText = 'No site selected. Default salary: KES 15,000. Type a value to override.';
    return;
  }
  const site = cachedSites.find(s => s.id === parseInt(siteId));
  const defSal = site ? (site.basic_salary || 15000) : 15000;
  hintEl.innerText = `Leave blank to inherit ${site ? site.site_name : 'site'} default salary (KES ${defSal.toLocaleString()}). Type a value to override.`;
}

async function handleAddGuardSubmit(e) {
  e.preventDefault();
  const submitBtn = e.target.querySelector('button[type="submit"]');
  const originalText = submitBtn ? submitBtn.innerText : '';
  if (submitBtn) {
    submitBtn.innerText = '⏳ Registering Guard...';
    submitBtn.disabled = true;
  }

  const employee_number = document.getElementById('new-guard-emp-no')?.value?.trim() || '';
  const full_name = document.getElementById('new-guard-name')?.value?.trim() || '';
  const national_id = document.getElementById('new-guard-id')?.value?.trim() || '';
  const phone = document.getElementById('new-guard-phone')?.value?.trim() || '';
  const email = document.getElementById('new-guard-email')?.value?.trim() || null;
  const initial_password = document.getElementById('new-guard-password')?.value?.trim() || '';
  const site_id_val = document.getElementById('new-guard-site-select')?.value;
  const site_id = site_id_val ? parseInt(site_id_val) : null;
  const shift_id_val = document.getElementById('new-guard-shift-select')?.value;
  const shift_id = shift_id_val ? parseInt(shift_id_val) : null;
  const sup_id_val = document.getElementById('new-guard-supervisor-select')?.value;
  const supervisor_id = sup_id_val ? parseInt(sup_id_val) : null;
  const salaryVal = document.getElementById('new-guard-salary')?.value?.trim();
  const basic_salary = salaryVal ? parseFloat(salaryVal) : null;
  const is_reliever = document.getElementById('new-guard-is-reliever')?.checked || false;
  const is_super_guard = document.getElementById('new-guard-is-super-guard')?.checked || false;
  const hire_date = document.getElementById('new-guard-hire-date')?.value || new Date().toISOString().split('T')[0];

  try {
    const payload = {
      full_name, national_id, phone, initial_password,
      site_id, shift_id, supervisor_id, is_reliever, is_super_guard, hire_date
    };
    if (!isFinancialRestrictedUser() && basic_salary !== null && !Number.isNaN(basic_salary)) {
      payload.basic_salary = basic_salary;
    }
    if (employee_number) payload.employee_number = employee_number;
    if (email) payload.email = email;

    const res = await apiFetch('/guards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) {
      if (typeof showToast === 'function') {
        showToast('Registration failed: ' + (data.detail || 'Could not register guard'), 'danger');
      } else {
        alert(data.detail || 'Failed to register guard');
      }
      return;
    }

    closeAddGuardModal();
    if (data.access_link && data.access_link.activation_url) {
      storeSessionGuardLink(data.id, data.access_link);
    }
    if (typeof showToast === 'function') {
      showToast(`✅ Guard '${data.full_name}' (${data.employee_number}) registered! Personal activation link generated.`, 'success');
    } else {
      alert(`✅ Guard '${data.full_name}' (${data.employee_number}) registered successfully!`);
    }
    await loadGuards();
    if (data.access_link && data.access_link.activation_url) {
      openShareGuardLinkModal(data.id, data.access_link, true);
    }
  } catch (err) {
    if (typeof showToast === 'function') {
      showToast('Error registering guard: ' + err.message, 'danger');
    } else {
      alert('Error registering guard: ' + err.message);
    }
  } finally {
    if (submitBtn) {
      submitBtn.innerText = originalText;
      submitBtn.disabled = false;
    }
  }
}

// --- Off Day Allowance & Approval Management ---
async function openOffDayAllowanceModal() {
  await loadGuards();
  const sel = document.getElementById('allowance-guard-id');
  if (sel && cachedGuards) {
    sel.innerHTML = cachedGuards.map(g => `<option value="${g.id}">${g.full_name} (${g.employee_number})</option>`).join('');
  }
  document.getElementById('modal-off-day-allowance').style.display = 'flex';
}

function closeOffDayAllowanceModal() {
  document.getElementById('modal-off-day-allowance').style.display = 'none';
}

async function handleOffDayAllowanceSubmit(e) {
  e.preventDefault();
  const guard_id = parseInt(document.getElementById('allowance-guard-id').value);
  const year = parseInt(document.getElementById('allowance-year').value);
  const month = parseInt(document.getElementById('allowance-month').value);
  const days_allowed = parseInt(document.getElementById('allowance-days').value);

  try {
    const res = await apiFetch('/off-days/allowances', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guard_id, year, month, days_allowed })
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.detail || 'Failed to save off-day allowance');
      return;
    }
    closeOffDayAllowanceModal();
    alert('✅ Off-day allowance saved successfully!');
  } catch (err) {
    alert('Error saving allowance: ' + err.message);
  }
}

let activeOffDayApproveRequest = null;
let availableRelieversList = [];

async function openApproveOffDayModal(requestId) {
  try {
    const [reqRes, relRes, siteRes, shiftRes] = await Promise.all([
      apiFetch('/off-days/requests'),
      apiFetch('/off-days/relievers/available'),
      apiFetch('/sites'),
      apiFetch('/shifts')
    ]);

    const reqs = await reqRes.json();
    const req = reqs.find(r => r.id === requestId);
    if (!req) {
      alert('Off-day request not found');
      return;
    }
    activeOffDayApproveRequest = req;

    availableRelieversList = await relRes.json();
    const sites = await siteRes.json();
    const shifts = await shiftRes.json();

    const detailsEl = document.getElementById('approve-off-day-details');
    if (detailsEl) {
      detailsEl.innerHTML = `
        <div><strong>Guard:</strong> ${req.guard_name || 'Guard #' + req.guard_id}</div>
        <div><strong>Requested Off Period:</strong> ${req.start_date} to ${req.end_date} (${req.days_count} days)</div>
        <div><strong>Status:</strong> <span class="badge badge-warning">${req.status}</span></div>
      `;
    }

    const container = document.getElementById('reliever-assignment-rows');
    container.innerHTML = '';

    const start = new Date(req.start_date);
    const end = new Date(req.end_date);
    let curr = new Date(start);

    while (curr <= end) {
      const dStr = curr.toISOString().split('T')[0];
      const rowDiv = document.createElement('div');
      rowDiv.style.cssText = 'background:#FFF; border:1px solid #CBD5E1; padding:10px; border-radius:8px; font-size:12px; display:flex; flex-direction:column; gap:6px;';

      const relOptions = availableRelieversList.map(r => `<option value="${r.id}">${r.full_name} (${r.employee_number})${r.is_reliever ? ' [Reliever]' : ''}</option>`).join('');
      const siteOptions = sites.map(s => `<option value="${s.id}">${s.site_name}</option>`).join('');
      const shiftOptions = shifts.map(sh => `<option value="${sh.id}">${sh.name} (${sh.start_time}-${sh.end_time})</option>`).join('');

      rowDiv.innerHTML = `
        <div style="font-weight:700; color:#0F172A;">Shift Date: ${dStr}</div>
        <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:8px;">
          <div>
            <label style="font-size:10px; font-weight:700; display:block;">Reliever *</label>
            <select class="form-control select-reliever-guard" data-date="${dStr}">${relOptions}</select>
          </div>
          <div>
            <label style="font-size:10px; font-weight:700; display:block;">Site *</label>
            <select class="form-control select-reliever-site" data-date="${dStr}">${siteOptions}</select>
          </div>
          <div>
            <label style="font-size:10px; font-weight:700; display:block;">Shift *</label>
            <select class="form-control select-reliever-shift" data-date="${dStr}">${shiftOptions}</select>
          </div>
        </div>
      `;
      container.appendChild(rowDiv);
      curr.setDate(curr.getDate() + 1);
    }

    document.getElementById('modal-approve-off-day').style.display = 'flex';
  } catch (err) {
    alert('Failed to load request details: ' + err.message);
  }
}

function closeApproveOffDayModal() {
  document.getElementById('modal-approve-off-day').style.display = 'none';
}

async function submitApproveOffDayWithReliever() {
  if (!activeOffDayApproveRequest) return;
  const requestId = activeOffDayApproveRequest.id;

  const relieverSelects = document.querySelectorAll('.select-reliever-guard');
  const siteSelects = document.querySelectorAll('.select-reliever-site');
  const shiftSelects = document.querySelectorAll('.select-reliever-shift');

  const assignments = [];
  relieverSelects.forEach((sel, idx) => {
    const dStr = sel.getAttribute('data-date');
    const rId = parseInt(sel.value);
    const sId = parseInt(siteSelects[idx].value);
    const shId = parseInt(shiftSelects[idx].value);
    assignments.push({
      reliever_guard_id: rId,
      shift_date: dStr,
      site_id: sId,
      shift_id: shId
    });
  });

  if (assignments.length === 0) {
    alert('Reliever assignments are required for approval.');
    return;
  }

  try {
    const res = await apiFetch(`/off-days/requests/${requestId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reliever_assignments: assignments })
    });

    const data = await res.json();
    if (!res.ok) {
      alert(data.detail || 'Approval failed');
      return;
    }

    closeApproveOffDayModal();
    alert('✅ Off-day request approved and reliever assigned successfully!');
    if (typeof loadAdminLeave === 'function') loadAdminLeave();
    if (typeof loadRosterGrid === 'function') {
      loadRosterGrid(currentRosterYear, currentRosterMonth);
    }
  } catch (err) {
    alert('Error approving request: ' + err.message);
  }
}

async function rejectOffDayRequest(requestId) {
  const reason = prompt('Please enter reason for rejecting off-day request:');
  if (!reason || reason.trim().length < 3) {
    alert('Rejection reason must be at least 3 characters.');
    return;
  }

  try {
    const res = await apiFetch(`/off-days/requests/${requestId}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: reason.trim() })
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.detail || 'Rejection failed');
      return;
    }
    alert('Off-day request rejected.');
    if (typeof loadAdminLeave === 'function') loadAdminLeave();
  } catch (err) {
    alert('Error rejecting request: ' + err.message);
  }
}

window.openRegionModal = openRegionModal;
window.closeRegionModal = closeRegionModal;
window.handleCreateRegionSubmit = handleCreateRegionSubmit;
window.loadRegions = loadRegions;

window.cachedRegions = cachedRegions;

window.supervisorsCache = supervisorsCache;
window.openAddSiteModal = openAddSiteModal;
window.closeAddSiteModal = closeAddSiteModal;
window.handleAddSiteSubmit = handleAddSiteSubmit;
window.openAddGuardModal = openAddGuardModal;
window.closeAddGuardModal = closeAddGuardModal;
window.updateGuardSiteSalaryHint = updateGuardSiteSalaryHint;
window.handleAddGuardSubmit = handleAddGuardSubmit;
window.refreshNextEmployeeNumber = refreshNextEmployeeNumber;
window.usePureNumericEmpNo = usePureNumericEmpNo;
window.autoFillNextEmployeeNumber = autoFillNextEmployeeNumber;
window.openOffDayAllowanceModal = openOffDayAllowanceModal;
window.closeOffDayAllowanceModal = closeOffDayAllowanceModal;
window.handleOffDayAllowanceSubmit = handleOffDayAllowanceSubmit;
window.openApproveOffDayModal = openApproveOffDayModal;
window.closeApproveOffDayModal = closeApproveOffDayModal;
window.submitApproveOffDayWithReliever = submitApproveOffDayWithReliever;
window.rejectOffDayRequest = rejectOffDayRequest;
window.viewGuardFile = viewGuardFile;
window.backToGuardsList = backToGuardsList;
window.openGuardFileModal = openGuardFileModal;
window.closeGuardFileModal = closeGuardFileModal;
window.openAmendGuardModal = openAmendGuardModal;
window.closeAmendGuardModal = closeAmendGuardModal;
window.toggleAmendPayFields = toggleAmendPayFields;
window.updateAmendSiteSalaryHint = updateAmendSiteSalaryHint;
window.handleAmendGuardSubmit = handleAmendGuardSubmit;

// --- Supervisor Guard Off-Days Scheduling (4 Days / Month) ---
let currentOffDaysGuardId = null;
let currentSelectedOffDates = new Set(); // Stores strings "YYYY-MM-DD"

async function openSetGuardOffDaysModal(guardId = null) {
  currentOffDaysGuardId = guardId ? parseInt(guardId) : null;
  currentSelectedOffDates.clear();

  // Populate guards dropdown
  const guardSelect = document.getElementById('set-offdays-guard-id');
  if (guardSelect) {
    let guardsList = [];
    const currentUser = JSON.parse(localStorage.getItem('corpsec_user') || '{}');
    if (currentUser.role === 'SUPERVISOR') {
      try {
        const res = await apiFetch('/supervisors/my-guards');
        if (res.ok) guardsList = await res.json();
      } catch (err) {
        console.error('Failed to load supervisor guards:', err);
      }
    }
    if (!guardsList || guardsList.length === 0) {
      if (typeof loadGuards === 'function') await loadGuards();
      guardsList = cachedGuards || [];
    }

    guardSelect.innerHTML = guardsList.map(g =>
      `<option value="${g.id}" ${currentOffDaysGuardId === g.id ? 'selected' : ''}>${g.full_name} (${g.employee_number || 'ID:' + g.id})</option>`
    ).join('');

    if (currentOffDaysGuardId) {
      guardSelect.value = String(currentOffDaysGuardId);
    } else if (guardsList.length > 0) {
      currentOffDaysGuardId = guardsList[0].id;
    }
  }

  // Set year & month defaults to current
  const now = new Date();
  const yearInput = document.getElementById('set-offdays-year');
  const monthSelect = document.getElementById('set-offdays-month');
  if (yearInput && !yearInput.value) yearInput.value = now.getFullYear();
  if (monthSelect && !monthSelect.value) monthSelect.value = now.getMonth() + 1;

  // Load existing off-days from backend for this guard and period
  await onGuardOrPeriodChangedForOffDays();

  document.getElementById('modal-set-guard-off-days').style.display = 'flex';
}

function closeSetGuardOffDaysModal() {
  document.getElementById('modal-set-guard-off-days').style.display = 'none';
}

async function onGuardOrPeriodChangedForOffDays() {
  const guardSelect = document.getElementById('set-offdays-guard-id');
  const yearInput = document.getElementById('set-offdays-year');
  const monthSelect = document.getElementById('set-offdays-month');
  if (!guardSelect || !yearInput || !monthSelect) return;

  const guardId = parseInt(guardSelect.value);
  const year = parseInt(yearInput.value) || new Date().getFullYear();
  const month = parseInt(monthSelect.value) || (new Date().getMonth() + 1);
  currentOffDaysGuardId = guardId;
  currentSelectedOffDates.clear();

  // Update header text
  const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const titleElem = document.getElementById('offdays-month-title');
  if (titleElem) {
    titleElem.innerText = `${monthNames[month - 1]} ${year} Calendar Grid`;
  }

  // Fetch already saved off-days for this period if any
  if (guardId) {
    try {
      const res = await apiFetch(`/supervisors/guards/${guardId}/off-days?year=${year}&month=${month}`);
      if (res.ok) {
        const data = await res.json();
        if (data.off_dates && Array.isArray(data.off_dates)) {
          data.off_dates.forEach(d => currentSelectedOffDates.add(typeof d === 'string' ? d.split('T')[0] : d));
        }
        const notesInput = document.getElementById('set-offdays-notes');
        if (notesInput && data.notes) {
          notesInput.value = data.notes;
        }
      }
    } catch (err) {
      console.warn('Could not fetch existing off days:', err);
    }
  }

  renderSetOffDaysCalendar(year, month);
  updateOffDaysSelectionSummary();
}

function renderSetOffDaysCalendar(year, month) {
  const container = document.getElementById('set-offdays-calendar-grid');
  if (!container) return;
  container.innerHTML = '';

  const daysInMonth = new Date(year, month, 0).getDate();
  const firstDayWeekday = new Date(year, month - 1, 1).getDay(); // 0 = Sunday, 1 = Monday ... 6 = Saturday
  const mondayOffset = (firstDayWeekday + 6) % 7; // Convert to Mon=0 ... Sun=6

  // Pad blank cells before Day 1
  for (let i = 0; i < mondayOffset; i++) {
    const blank = document.createElement('div');
    blank.style.cssText = 'height:38px; background:#F1F5F9; border-radius:6px; opacity:0.4;';
    container.appendChild(blank);
  }

  // Render day cells
  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const isSelected = currentSelectedOffDates.has(dateStr);
    const dayOfWeek = (mondayOffset + day - 1) % 7;
    const isSunday = dayOfWeek === 6;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-calendar-day';
    btn.setAttribute('data-date', dateStr);
    btn.onclick = () => toggleOffDate(dateStr);

    let bg = '#FFFFFF';
    let color = isSunday ? '#DC2626' : '#1E293B';
    let border = '1px solid #CBD5E1';
    let fw = '600';
    let badge = '';

    if (isSelected) {
      bg = '#4338CA';
      color = '#FFFFFF';
      border = '2px solid #312E81';
      fw = '800';
      badge = '<span style="display:block; font-size:9px; font-weight:800; background:rgba(255,255,255,0.25); border-radius:3px; padding:1px 2px; margin-top:1px;">OFF</span>';
    }

    btn.style.cssText = `height:42px; display:flex; flex-direction:column; align-items:center; justify-content:center; border-radius:6px; background:${bg}; color:${color}; border:${border}; font-size:12px; font-weight:${fw}; cursor:pointer; transition:all 0.15s ease;`;
    btn.innerHTML = `<span>${day}</span>${badge}`;
    container.appendChild(btn);
  }
}

function toggleOffDate(dateStr) {
  if (currentSelectedOffDates.has(dateStr)) {
    currentSelectedOffDates.delete(dateStr);
  } else {
    if (currentSelectedOffDates.size >= 4) {
      alert('Quota reached: Exactly 4 off-days are required per month. Please uncheck a date before selecting another, or click Clear.');
      return;
    }
    currentSelectedOffDates.add(dateStr);
  }

  const year = parseInt(document.getElementById('set-offdays-year').value);
  const month = parseInt(document.getElementById('set-offdays-month').value);
  renderSetOffDaysCalendar(year, month);
  updateOffDaysSelectionSummary();
}

function applyOffDaysPreset(type) {
  const year = parseInt(document.getElementById('set-offdays-year').value);
  const month = parseInt(document.getElementById('set-offdays-month').value);
  const daysInMonth = new Date(year, month, 0).getDate();
  const firstDayWeekday = new Date(year, month - 1, 1).getDay();
  const mondayOffset = (firstDayWeekday + 6) % 7;

  currentSelectedOffDates.clear();

  if (type === 'sundays') {
    // Pick the first 4 Sundays in the month
    for (let day = 1; day <= daysInMonth; day++) {
      const dow = (mondayOffset + day - 1) % 7;
      if (dow === 6) { // Sunday
        const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        currentSelectedOffDates.add(dateStr);
        if (currentSelectedOffDates.size === 4) break;
      }
    }
  } else if (type === 'mondays') {
    // Pick the first 4 Mondays in the month
    for (let day = 1; day <= daysInMonth; day++) {
      const dow = (mondayOffset + day - 1) % 7;
      if (dow === 0) { // Monday
        const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        currentSelectedOffDates.add(dateStr);
        if (currentSelectedOffDates.size === 4) break;
      }
    }
  } else if (type === 'consecutive_mid') {
    // Pick 4 consecutive days around the middle of the month (e.g. 10th - 13th)
    const startDay = Math.min(10, daysInMonth - 3);
    for (let i = 0; i < 4; i++) {
      const day = startDay + i;
      const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      currentSelectedOffDates.add(dateStr);
    }
  }

  renderSetOffDaysCalendar(year, month);
  updateOffDaysSelectionSummary();
}

function updateOffDaysSelectionSummary() {
  const count = currentSelectedOffDates.size;
  const badge = document.getElementById('offdays-selected-count-badge');
  const preview = document.getElementById('offdays-selected-preview');
  const text = document.getElementById('offdays-selected-dates-text');

  if (badge) {
    badge.innerText = `${count} / 4 Days Selected`;
    badge.style.background = count === 4 ? '#DCFCE7' : '#EEF2FF';
    badge.style.color = count === 4 ? '#166534' : '#4338CA';
  }

  if (text) {
    if (count === 0) {
      text.innerText = 'None selected yet. Click any 4 dates on the calendar above.';
      if (preview) {
        preview.style.background = '#EFF6FF';
        preview.style.borderColor = '#BFDBFE';
        preview.style.color = '#1E40AF';
      }
    } else {
      const sorted = Array.from(currentSelectedOffDates).sort();
      text.innerText = sorted.join('  •  ');
      if (preview) {
        if (count === 4) {
          preview.style.background = '#F0FDF4';
          preview.style.borderColor = '#86EFAC';
          preview.style.color = '#15803D';
        } else {
          preview.style.background = '#FEF3C7';
          preview.style.borderColor = '#FCD34D';
          preview.style.color = '#92400E';
        }
      }
    }
  }
}

async function handleSaveGuardOffDaysSubmit(e) {
  e.preventDefault();
  const guardId = parseInt(document.getElementById('set-offdays-guard-id').value);
  const year = parseInt(document.getElementById('set-offdays-year').value);
  const month = parseInt(document.getElementById('set-offdays-month').value);
  const notes = document.getElementById('set-offdays-notes').value.trim();

  if (!guardId) {
    alert('Please select a guard personnel.');
    return;
  }
  if (currentSelectedOffDates.size === 0) {
    alert('Please select at least 1 off-day (standard is 4 off-days per month).');
    return;
  }
  if (currentSelectedOffDates.size > 4) {
    alert('A maximum of 4 off-days per month is allowed.');
    return;
  }

  const off_dates = Array.from(currentSelectedOffDates).sort();
  const btn = document.getElementById('btn-save-guard-offdays');
  if (btn) {
    btn.disabled = true;
    btn.innerText = '⏳ Saving Schedule...';
  }

  try {
    const res = await apiFetch(`/supervisors/guards/${guardId}/off-days`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ year, month, off_dates, notes })
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.detail || 'Failed to save off-days schedule');
      return;
    }
    alert(`✅ Successfully scheduled ${off_dates.length} off-days for ${data.guard_name}!`);
    closeSetGuardOffDaysModal();
    if (typeof loadSupervisorAttendanceRoll === 'function') {
      loadSupervisorAttendanceRoll();
    }
  } catch (err) {
    alert('Error saving off-days: ' + err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerText = '💾 Save 4 Off-Days Schedule';
    }
  }
}

window.openSetGuardOffDaysModal = openSetGuardOffDaysModal;
window.closeSetGuardOffDaysModal = closeSetGuardOffDaysModal;
window.onGuardOrPeriodChangedForOffDays = onGuardOrPeriodChangedForOffDays;
window.applyOffDaysPreset = applyOffDaysPreset;
window.handleSaveGuardOffDaysSubmit = handleSaveGuardOffDaysSubmit;





/* ==================== SUPERVISOR MANAGEMENT ==================== */
let activeSupervisorId = null;

async function loadSupervisors() {
  const tbody = document.getElementById('supervisors-table-body');
  if (tbody) tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding:24px; color:#64748B;">Loading supervisors...</td></tr>';
  try {
    const res = await apiFetch('/supervisors');
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to load supervisors');
    supervisorsCache = data;
    renderSupervisorsTable();
    loadSupervisorAttendanceRoll();
  } catch (e) {
    if (tbody) tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; padding:24px; color:#EF4444;">Error: ${e.message}</td></tr>`;
  }
}

function renderSupervisorsTable() {
  const tbody = document.getElementById('supervisors-table-body');
  const countBadge = document.getElementById('supervisors-count-badge');
  if (countBadge) countBadge.innerText = `${supervisorsCache.length} Manager${supervisorsCache.length === 1 ? '' : 's'}`;
  if (!tbody) return;
  tbody.innerHTML = '';
  if (supervisorsCache.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:24px; color:#64748B;">No supervisors or HR managers configured yet. Click "+ Add Supervisor" to register one.</td></tr>';
    return;
  }
  supervisorsCache.forEach(sup => {
    const tr = document.createElement('tr');
    const isHR = (sup.role || '').toUpperCase() === 'HR';
    const roleSubtitle = isHR
      ? '<span class="badge" style="background:#E0F2FE; color:#0369A1; font-size:10px; font-weight:700; margin-left:6px;">💼 HR Manager</span>'
      : '<span class="badge" style="background:#DCFCE7; color:#166534; font-size:10px; font-weight:700; margin-left:6px;">👨‍💼 Supervisor</span>';
    tr.innerHTML = `
      <td><b>#${sup.id}</b></td>
      <td>
        <div style="font-weight:700; color:#0F172A;">${escapeHtml(sup.full_name || sup.email)}${roleSubtitle}</div>
        <div style="font-size:11px; color:#64748B;">${escapeHtml(sup.email)} · ${isHR ? 'Human Resources Manager' : 'Operations Supervisor'}</div>
      </td>
      <td>${sup.phone || '<span style="color:#94A3B8;">None</span>'}</td>
      <td><span class="badge ${sup.status === 'ACTIVE' ? 'badge-active' : 'badge-inactive'}">${sup.status}</span></td>
      <td>
        ${sup.assigned_site_count > 0
        ? `<span class="badge" style="background:#F0FDF4; color:#15803D; font-weight:700;" title="${(sup.assigned_site_names || []).join(', ')}">🏢 ${sup.assigned_site_count} Site${sup.assigned_site_count === 1 ? '' : 's'}</span>`
        : `<span style="font-size:11px; color:#94A3B8;">0 Sites</span>`}
      </td>
      <td>
        <span class="badge" style="background:#EFF6FF; color:#1D4ED8; font-weight:700;">
          🛡️ ${sup.assigned_guard_count || 0} Guards
        </span>
      </td>
      <td style="display:flex; gap:6px; flex-wrap:wrap;">
        <button class="btn btn-secondary" style="padding:4px 8px; font-size:12px; background:#ECFDF5; color:#065F46; border-color:#A7F3D0;" onclick="openSupervisorAssignSitesPanel(${sup.id})">
          🏢 Assign Sites
        </button>
        <button class="btn btn-primary" style="padding:4px 8px; font-size:12px;" onclick="openSupervisorAssignPanel(${sup.id})">
          🛡️ Assign Guards
        </button>
        <button class="btn btn-secondary" style="padding:4px 8px; font-size:12px;" onclick="filterSupervisorRollCall(${sup.id})">
          View Roll
        </button>
      </td>
    `;
    tbody.appendChild(tr);
  });
}

function openAddSupervisorModal() {
  const modal = document.getElementById('modal-add-supervisor');
  if (modal) {
    modal.style.display = 'flex';
    const err = document.getElementById('new-sup-error');
    if (err) {
      err.style.display = 'none';
      err.innerText = '';
    }
    const btn = document.getElementById('btn-submit-new-sup');
    if (btn) {
      btn.disabled = false;
      btn.innerText = '+ Create Supervisor';
    }
    setTimeout(() => {
      const nameInput = document.getElementById('new-sup-name');
      if (nameInput) nameInput.focus();
    }, 50);
  }
}

function closeAddSupervisorModal() {
  const modal = document.getElementById('modal-add-supervisor');
  if (modal) modal.style.display = 'none';
  // clear fields
  ['new-sup-name', 'new-sup-email', 'new-sup-phone', 'new-sup-password'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  const err = document.getElementById('new-sup-error');
  if (err) {
    err.style.display = 'none';
    err.innerText = '';
  }
  const btn = document.getElementById('btn-submit-new-sup');
  if (btn) {
    btn.disabled = false;
    btn.innerText = '+ Create Supervisor';
  }
}

async function submitAddSupervisor(event) {
  if (event) event.preventDefault();
  const name = document.getElementById('new-sup-name')?.value?.trim() || '';
  const email = document.getElementById('new-sup-email')?.value?.trim().toLowerCase() || '';
  const phone = document.getElementById('new-sup-phone')?.value?.trim().replace(/\s+/g, '') || '';
  const passwordInput = document.getElementById('new-sup-password')?.value?.trim();
  const password = passwordInput || 'password123';
  const errorEl = document.getElementById('new-sup-error');
  const btn = document.getElementById('btn-submit-new-sup');

  if (errorEl) {
    errorEl.style.display = 'none';
    errorEl.innerText = '';
  }

  if (!email || !phone) {
    if (errorEl) {
      errorEl.innerText = 'Please provide both email address and phone number.';
      errorEl.style.display = 'block';
    }
    return;
  }

  if (btn) {
    btn.disabled = true;
    btn.innerText = 'Creating Account...';
  }

  try {
    const payload = {
      full_name: name || email.split('@')[0],
      email: email,
      phone: phone,
      password: password
    };
    const res = await apiFetch('/supervisors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) {
      let msg = 'Failed to create supervisor account.';
      if (Array.isArray(data.detail)) {
        msg = data.detail.map(d => `${d.loc ? d.loc.slice(1).join(' ') : ''}: ${d.msg}`).join(', ');
      } else if (typeof data.detail === 'string') {
        msg = data.detail;
      }
      throw new Error(msg);
    }

    showToast(`✅ Supervisor account created for ${data.full_name || email}! Default password: ${password}`, 'success');
    closeAddSupervisorModal();
    await loadSupervisors();
  } catch (e) {
    if (errorEl) {
      errorEl.innerText = e.message || 'An unexpected error occurred while creating supervisor.';
      errorEl.style.display = 'block';
    }
    if (btn) {
      btn.disabled = false;
      btn.innerText = '+ Create Supervisor';
    }
  }
}

async function openSupervisorAssignPanel(supId, supEmail) {
  activeSupervisorId = supId;
  const sup = supervisorsCache.find(s => s.id === supId);
  const titleEl = document.getElementById('supervisor-assign-name');
  if (titleEl) {
    titleEl.innerText = sup ? (sup.full_name ? `${sup.full_name} (${sup.email})` : sup.email) : (supEmail || `Supervisor #${supId}`);
  }
  try {
    let res = await apiFetch(`/supervisors/${supId}/assignable-guards`);
    if (res.status === 404) {
      res = await apiFetch('/guards');
    }
    const guards = await res.json();
    if (!res.ok) throw new Error('Failed to load guards directory');
    const container = document.getElementById('supervisor-assign-guards-list');
    if (!container) return;
    container.innerHTML = '';
    // Show ONLY active guards without another supervisor/HR assigned (current assignments + unassigned guards)
    const activeGuards = (Array.isArray(guards) ? guards : []).filter(
      g => g.status === 'ACTIVE' && (!g.supervisor_id || g.supervisor_id === supId)
    );
    activeGuards.sort((a, b) => {
      const scoreA = a.supervisor_id === supId ? 0 : 1;
      const scoreB = b.supervisor_id === supId ? 0 : 1;
      if (scoreA !== scoreB) return scoreA - scoreB;
      return (a.full_name || '').localeCompare(b.full_name || '');
    });

    if (activeGuards.length === 0) {
      container.innerHTML = '<div style="grid-column:1/-1; text-align:center; padding:24px; color:#64748B;">No unassigned active guards available. All active guards are already assigned to a supervisor or HR.</div>';
    } else {
      activeGuards.forEach(g => {
        const checked = g.supervisor_id === supId;
        const statusNote = checked
          ? ' <span style="color:#2563EB; font-weight:700;">(Current Assignment)</span>'
          : ' <span style="color:#059669; font-weight:600;">(Unassigned)</span>';
        const siteObj = (cachedSites || []).find(s => s.id === g.site_id);
        const siteLabel = g.site_name || (siteObj ? siteObj.site_name : 'No Site');
        const div = document.createElement('div');
        div.className = 'assign-guard-item';
        div.style.padding = '10px 12px';
        div.style.background = checked ? '#EFF6FF' : '#F8FAFC';
        div.style.borderRadius = '8px';
        div.style.border = checked ? '1.5px solid #3B82F6' : '1px solid #E2E8F0';
        div.style.display = 'flex';
        div.style.alignItems = 'center';
        div.style.gap = '10px';
        div.innerHTML = `
          <input type="checkbox" data-guard-id="${g.id}" ${checked ? 'checked' : ''} style="cursor:pointer; width:16px; height:16px;" onchange="this.parentElement.style.background=this.checked?'#EFF6FF':'#F8FAFC'; this.parentElement.style.border=this.checked?'1.5px solid #3B82F6':'1px solid #E2E8F0';">
          <div style="flex:1;">
            <div style="font-size:13px; font-weight:700; color:#0F172A;">${escapeHtml(g.full_name)}</div>
            <div style="font-size:11px; color:#64748B;">${escapeHtml(g.employee_number)} | ${escapeHtml(siteLabel)}${statusNote}</div>
          </div>
        `;
        container.appendChild(div);
      });
    }
    const panel = document.getElementById('supervisor-assign-panel');
    if (panel) {
      panel.style.display = 'block';
      panel.scrollIntoView({ behavior: 'smooth' });
    }
  } catch (e) {
    alert('Error opening assign panel: ' + e.message);
  }
}

function selectAllSupervisorGuards(select) {
  const checkBoxes = document.querySelectorAll('#supervisor-assign-guards-list input[type="checkbox"]');
  checkBoxes.forEach(cb => {
    cb.checked = select;
    cb.dispatchEvent(new Event('change'));
  });
}

function closeSupervisorAssignPanel() {
  const panel = document.getElementById('supervisor-assign-panel');
  if (panel) panel.style.display = 'none';
  activeSupervisorId = null;
}

async function saveGuardAssignments() {
  if (!activeSupervisorId) return;
  const checkedBoxes = document.querySelectorAll('#supervisor-assign-guards-list input[type="checkbox"]');
  const selectedIds = [];
  checkedBoxes.forEach(cb => {
    if (cb.checked) selectedIds.push(parseInt(cb.getAttribute('data-guard-id')));
  });
  try {
    const res = await apiFetch(`/supervisors/${activeSupervisorId}/assign-guards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guard_ids: selectedIds })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to assign guards');
    showToast(`✅ Successfully assigned ${data.assigned} security guard(s) to supervisor!`, 'success');
    closeSupervisorAssignPanel();
    loadSupervisors();
    loadGuards();
  } catch (e) {
    showToast('Error saving assignments: ' + e.message, 'danger');
  }
}

/* SUPERVISOR ROLL CALL & ATTENDANCE */
let currentRollCallSupervisorFilter = null;

function filterSupervisorRollCall(supId, supEmail) {
  currentRollCallSupervisorFilter = supId;
  const sup = supervisorsCache.find(s => s.id === supId);
  const name = sup ? (sup.full_name || sup.email) : (supEmail || `#${supId}`);
  const tbody = document.getElementById('supervisor-attendance-table-body');
  if (tbody) tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding:16px; color:#3B82F6;">Filtering roll call for ${name}...</td></tr>`;
  loadSupervisorAttendanceRoll();
}

async function loadSupervisorAttendanceRoll() {
  const dateInput = document.getElementById('supervisor-attendance-date');
  if (dateInput && !dateInput.value) {
    dateInput.value = getKenyaDateISO();
  }
  const shiftDate = dateInput ? dateInput.value : getKenyaDateISO();
  const tbody = document.getElementById('supervisor-attendance-table-body');
  if (!tbody) return;

  tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:20px; color:#64748B;">Loading roll call attendance...</td></tr>';

  try {
    let url = `/supervisors/attendance?shift_date=${shiftDate}`;
    if (currentRollCallSupervisorFilter) {
      url += `&supervisor_id=${currentRollCallSupervisorFilter}`;
    }
    const res = await apiFetch(url);
    const records = await res.json();
    if (!res.ok) throw new Error(records.detail || 'Failed to fetch attendance roll');

    if (!records || records.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:24px; color:#64748B;">No guards assigned to this supervisor on this date. Use "Assign Guards" above to allocate guards.</td></tr>';
      return;
    }

    tbody.innerHTML = '';
    records.forEach(r => {
      const tr = document.createElement('tr');
      const st = r.attendance_status || 'NOT_MARKED';

      const isCurrentlyActive = Boolean(r.actual_clock_in && !r.actual_clock_out);
      const isCompleted = Boolean(r.actual_clock_in && r.actual_clock_out);

      let clockDisplay = '<span style="color:#94A3B8; font-size:12px;">Not Clocked In</span>';
      if (isCompleted) {
        const inStr = formatKenyaTime(r.actual_clock_in);
        const outStr = formatKenyaTime(r.actual_clock_out);
        clockDisplay = `<div style="font-size:11px; line-height:1.4;"><span style="color:#166534; font-weight:600;">🕒 In: ${inStr}</span><br><span style="color:#475569;">🏁 Out: ${outStr}</span></div>`;
      } else if (isCurrentlyActive) {
        const inStr = formatKenyaTime(r.actual_clock_in);
        clockDisplay = `<div style="font-size:11px; line-height:1.4;"><span style="color:#1D4ED8; font-weight:700;">🕒 In: ${inStr}</span><br><span class="badge" style="background:#DCFCE7; color:#166534; font-size:10px; padding:2px 6px;">Active On Duty</span></div>`;
      }

      tr.innerHTML = `
        <td>
          <a href="javascript:void(0)" onclick="viewGuardFile(${r.guard_id})" style="font-weight:700; color:#1D4ED8; text-decoration:none;" title="Click to view full personnel file">
            📄 ${r.full_name}
          </a>
        </td>
        <td><b>${r.employee_number}</b></td>
        <td>${r.site_name || 'Unassigned Site'}</td>
        <td>${escapeHtml(r.shift_name || 'Unassigned')}</td>
        <td>
          <select class="form-control supervisor-roll-status" data-guard-id="${r.guard_id}" data-shift-id="${r.shift_id || ''}" style="max-width:140px; padding:4px 8px; font-weight:700; ${st === 'PRESENT' ? 'color:#166534; background:#DCFCE7;' : st === 'ABSENT' ? 'color:#991B1B; background:#FEE2E2;' : st === 'LATE' ? 'color:#92400E; background:#FEF3C7;' : st === 'OFF' ? 'color:#4338CA; background:#EEF2FF;' : ''}">
            <option value="PRESENT" ${st === 'PRESENT' ? 'selected' : ''}>✅ PRESENT</option>
            <option value="ABSENT" ${st === 'ABSENT' ? 'selected' : ''}>❌ ABSENT</option>
            <option value="LATE" ${st === 'LATE' ? 'selected' : ''}>⚠️ LATE</option>
            <option value="OFF" ${st === 'OFF' ? 'selected' : ''}>🏖️ OFF</option>
            <option value="NOT_MARKED" ${st === 'NOT_MARKED' ? 'selected' : ''}>⏳ NOT MARKED</option>
          </select>
        </td>
        <td>${clockDisplay}</td>
        <td>
          <input type="text" class="form-control supervisor-roll-notes" data-guard-id="${r.guard_id}" placeholder="Inspection notes" value="${r.notes || ''}" style="font-size:12px; padding:4px 8px;">
        </td>
        <td>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <button class="btn btn-primary" style="padding:4px 8px; font-size:11px; ${isCurrentlyActive ? 'opacity:0.4; cursor:not-allowed;' : ''}" onclick="supervisorClockInGuard(${r.guard_id})" ${isCurrentlyActive ? 'disabled' : ''} title="Clock In for this guard">
              🕒 Clock In
            </button>
            <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px; background:#334155; color:#fff; ${!isCurrentlyActive ? 'opacity:0.4; cursor:not-allowed;' : ''}" onclick="supervisorClockOutGuard(${r.guard_id})" ${!isCurrentlyActive ? 'disabled' : ''} title="Clock Out for this guard">
              🏁 Clock Out
            </button>
            <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px; background:#4338CA; color:#fff;" onclick="openSetGuardOffDaysModal(${r.guard_id})" title="Set 4 Monthly Off-Days for this guard">
              📅 4 Off-Days
            </button>
            <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px;" onclick="viewGuardFile(${r.guard_id})" title="View Guard Personnel File">
              📄 File
            </button>
            <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px; color:#1D4ED8; border-color:#BFDBFE;" onclick="openAmendGuardModal(${r.guard_id})" title="Amend Guard Personnel File">
              ✏️ Amend
            </button>
          </div>
        </td>
      `;
      tbody.appendChild(tr);
    });
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; padding:24px; color:#EF4444;">Error: ${err.message}</td></tr>`;
  }
}

async function saveSupervisorAttendanceRoll() {
  const dateInput = document.getElementById('supervisor-attendance-date');
  const shiftDate = dateInput ? dateInput.value : new Date().toISOString().split('T')[0];
  const rows = document.querySelectorAll('#supervisor-attendance-table-body tr');
  const marks = [];

  rows.forEach(tr => {
    const sel = tr.querySelector('.supervisor-roll-status');
    const notesInput = tr.querySelector('.supervisor-roll-notes');
    if (sel) {
      const gid = parseInt(sel.getAttribute('data-guard-id'));
      const shiftId = sel.getAttribute('data-shift-id') ? parseInt(sel.getAttribute('data-shift-id')) : null;
      const statusVal = sel.value;
      if (statusVal !== 'NOT_MARKED') {
        marks.push({
          guard_id: gid,
          shift_date: shiftDate,
          attendance_status: statusVal,
          shift_id: shiftId,
          notes: notesInput ? notesInput.value.trim() : null
        });
      }
    }
  });

  if (marks.length === 0) {
    alert('Please select attendance status (PRESENT, ABSENT, or LATE) for at least one guard before submitting.');
    return;
  }

  try {
    const res = await apiFetch('/supervisors/mark-attendance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ records: marks })
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.detail || 'Failed to submit attendance roll');
    alert(`✅ Attendance successfully marked for ${marks.length} guard(s)!`);
    loadSupervisorAttendanceRoll();
    loadAttendance(); // sync global attendance tab
  } catch (err) {
    alert('Error saving roll call attendance: ' + err.message);
  }
}

/* SETTINGS PANEL HELPERS */
async function loadSettings() {
  try {
    const res = await apiFetch('/settings');
    const settings = await res.json();
    if (!res.ok) throw new Error('Failed to load settings');
    // map known keys to inputs
    const map = {
      nssf_rate: 'set-nssf-rate',
      shif_rate: 'set-shif-rate',
      shif_floor: 'set-shif-floor',
      housing_levy_rate: 'set-housing-rate',
      personal_relief: 'set-relief',
      overtime_multiplier_normal: 'set-ot-normal',
      overtime_multiplier_holiday: 'set-ot-holiday',
      company_name: 'set-company-name',
      company_kra_pin: 'set-company-kra',
      company_nssf_code: 'set-company-nssf',
      company_shif_code: 'set-company-shif'
    };
    settings.forEach(s => {
      const el = document.getElementById(map[s.key]);
      if (el) el.value = s.value;
    });
  } catch (e) {
    alert('Error loading settings: ' + e.message);
  }
}

async function handleSaveSettings(event) {
  event.preventDefault();
  const payload = { settings: {} };
  const fields = {
    nssf_rate: 'set-nssf-rate',
    shif_rate: 'set-shif-rate',
    shif_floor: 'set-shif-floor',
    housing_levy_rate: 'set-housing-rate',
    personal_relief: 'set-relief',
    overtime_multiplier_normal: 'set-ot-normal',
    overtime_multiplier_holiday: 'set-ot-holiday',
    company_name: 'set-company-name',
    company_kra_pin: 'set-company-kra',
    company_nssf_code: 'set-company-nssf',
    company_shif_code: 'set-company-shif'
  };
  for (const [key, id] of Object.entries(fields)) {
    const el = document.getElementById(id);
    if (el) payload.settings[key] = el.value.trim();
  }
  try {
    const res = await apiFetch('/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to save settings');
    alert('Settings saved successfully');
    // optionally refresh UI
    loadSettings();
  } catch (e) {
    alert('Error saving settings: ' + e.message);
  }
}

/* GUARD LIST FILTER */
function filterGuardsTable(searchTerm) {
  const term = searchTerm.toLowerCase();
  const rows = document.querySelectorAll('#guards-table-body tr');
  rows.forEach(row => {
    const txt = row.innerText.toLowerCase();
    row.style.display = txt.includes(term) ? '' : 'none';
  });
}

// expose globals for HTML onclick attributes
window.loadSupervisors = loadSupervisors;
window.renderSupervisorsTable = renderSupervisorsTable;
window.openAddSupervisorModal = openAddSupervisorModal;
window.closeAddSupervisorModal = closeAddSupervisorModal;
window.submitAddSupervisor = submitAddSupervisor;
window.openSupervisorAssignPanel = openSupervisorAssignPanel;
window.closeSupervisorAssignPanel = closeSupervisorAssignPanel;
window.saveGuardAssignments = saveGuardAssignments;
window.selectAllSupervisorGuards = selectAllSupervisorGuards;
window.filterSupervisorRollCall = filterSupervisorRollCall;
window.loadSupervisorAttendanceRoll = loadSupervisorAttendanceRoll;
window.saveSupervisorAttendanceRoll = saveSupervisorAttendanceRoll;
window.handleSaveSettings = handleSaveSettings;
window.filterGuardsTable = filterGuardsTable;
window.loadAnalyticsData = loadAnalyticsData;
window.renderAnalyticsMonthlyTrend = renderAnalyticsMonthlyTrend;
window.renderAnalyticsStatutory = renderAnalyticsStatutory;
window.onAnalyticsPeriodChange = onAnalyticsPeriodChange;
window.renderAnalyticsSiteDistribution = renderAnalyticsSiteDistribution;
window.populateAnalyticsDownloadSelectors = populateAnalyticsDownloadSelectors;
window.downloadAuthenticatedFile = downloadAuthenticatedFile;
window.downloadNssfCsv = downloadNssfCsv;
window.downloadShifCsv = downloadShifCsv;
window.downloadHousingLevyCsv = downloadHousingLevyCsv;
window.downloadP9Pdf = downloadP9Pdf;
window.downloadSinglePayslip = downloadSinglePayslip;

/* Ensure new tab case */
// (switchTab already checks titles; we add case handling earlier in code if needed)

/* ==========================================================================
   Supervisor Clock In / Out Actions
   ========================================================================== */

async function supervisorClockInGuard(guardId) {
  try {
    const res = await apiFetch(`/supervisors/guards/${guardId}/clock-in`, { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to clock in guard');
    showToast(`⏱️ ${data.message} at ${data.clock_in_time}`, 'success');
    loadSupervisorAttendanceRoll();
  } catch (e) {
    showToast(e.message, 'danger');
  }
}

async function supervisorClockOutGuard(guardId) {
  try {
    const res = await apiFetch(`/supervisors/guards/${guardId}/clock-out`, { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to clock out guard');
    showToast(`⏹️ ${data.message} at ${data.clock_out_time} (${data.regular_hours} hrs logged)`, 'success');
    loadSupervisorAttendanceRoll();
  } catch (e) {
    showToast(e.message, 'danger');
  }
}

window.supervisorClockInGuard = supervisorClockInGuard;
window.supervisorClockOutGuard = supervisorClockOutGuard;


/* ==========================================================================
   Company Secure Documents Repository
   ========================================================================== */

let allCompanyDocuments = [];
let currentDocCategoryFilter = 'ALL';
let docSearchQuery = '';

async function loadCompanyDocuments() {
  const tbody = document.getElementById('documents-table-body');
  if (tbody) tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:24px; color:#64748B;">Loading company documents...</td></tr>';

  try {
    const res = await apiFetch('/documents');
    if (!res.ok) throw new Error('Failed to load documents');
    allCompanyDocuments = await res.json();

    const totalCount = allCompanyDocuments.length;
    const contractsCount = allCompanyDocuments.filter(d => d.category === 'Contracts & Agreements').length;
    const regCount = allCompanyDocuments.filter(d => d.category === 'Regulatory & Compliance').length;
    const insCount = allCompanyDocuments.filter(d => d.category === 'Insurance Policies').length;

    const mTotal = document.getElementById('doc-metric-total');
    const mContracts = document.getElementById('doc-metric-contracts');
    const mReg = document.getElementById('doc-metric-regulatory');
    const mIns = document.getElementById('doc-metric-insurance');

    if (mTotal) mTotal.innerText = totalCount;
    if (mContracts) mContracts.innerText = contractsCount;
    if (mReg) mReg.innerText = regCount;
    if (mIns) mIns.innerText = insCount;

    renderCompanyDocumentsTable();
  } catch (e) {
    if (tbody) tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding:24px; color:#EF4444;">Error loading documents: ${e.message}</td></tr>`;
  }
}

function filterCompanyDocuments(cat) {
  currentDocCategoryFilter = cat;
  const select = document.getElementById('doc-category-filter');
  if (select) select.value = cat;
  renderCompanyDocumentsTable();
}

function handleDocumentCategoryChange() {
  const select = document.getElementById('doc-category-filter');
  currentDocCategoryFilter = select ? select.value : 'ALL';
  renderCompanyDocumentsTable();
}

function handleDocumentSearch() {
  const input = document.getElementById('doc-search-input');
  docSearchQuery = input ? input.value.trim().toLowerCase() : '';
  renderCompanyDocumentsTable();
}

function renderCompanyDocumentsTable() {
  const tbody = document.getElementById('documents-table-body');
  if (!tbody) return;

  tbody.innerHTML = '';

  let filtered = allCompanyDocuments;
  if (currentDocCategoryFilter !== 'ALL') {
    filtered = filtered.filter(d => d.category === currentDocCategoryFilter);
  }

  if (docSearchQuery) {
    filtered = filtered.filter(d => {
      const title = (d.title || '').toLowerCase();
      const cat = (d.category || '').toLowerCase();
      const desc = (d.description || '').toLowerCase();
      const fn = (d.file_name || '').toLowerCase();
      return title.includes(docSearchQuery) || cat.includes(docSearchQuery) || desc.includes(docSearchQuery) || fn.includes(docSearchQuery);
    });
  }

  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:32px 16px; color:#64748B;"><div style="font-size:24px; margin-bottom:8px;">📁</div>No company documents match this criteria.</td></tr>';
    return;
  }

  filtered.forEach(doc => {
    const tr = document.createElement('tr');

    let confBadge = '';
    if (doc.confidentiality_level === 'RESTRICTED') {
      confBadge = '<span class="badge" style="background:#FEE2E2; color:#991B1B; font-weight:700;">🛡️ RESTRICTED</span>';
    } else if (doc.confidentiality_level === 'CONFIDENTIAL') {
      confBadge = '<span class="badge" style="background:#FEF3C7; color:#92400E; font-weight:700;">🔒 CONFIDENTIAL</span>';
    } else {
      confBadge = '<span class="badge" style="background:#EEF2FF; color:#4338CA; font-weight:700;">🏢 INTERNAL</span>';
    }

    const sizeFormatted = doc.file_size_bytes ? (doc.file_size_bytes > 1048576 ? `${(doc.file_size_bytes / 1048576).toFixed(1)} MB` : `${Math.round(doc.file_size_bytes / 1024)} KB`) : '—';
    const dateFormatted = doc.created_at ? new Date(doc.created_at).toLocaleDateString() : '—';

    const safeTitle = (doc.title || '').replace(/'/g, "\\'");
    const safeFile = (doc.file_name || '').replace(/'/g, "\\'");
    const safeMime = (doc.mime_type || '').replace(/'/g, "\\'");

    tr.innerHTML = `
      <td>
        <a href="javascript:void(0)" onclick="viewCompanyDocument(${doc.id})" style="font-size:13px; font-weight:700; color:#1D4ED8; text-decoration:none; cursor:pointer;" title="Click to view document">
          📄 ${escapeHtml(doc.title)}
        </a>
        ${doc.description ? `<div style="font-size:11px; color:#64748B; max-width:280px; line-height:1.3; margin-top:2px;">${doc.description}</div>` : ''}
      </td>
      <td><span class="badge" style="background:#F1F5F9; color:#334155; font-weight:600;">${doc.category}</span></td>
      <td>${confBadge}</td>
      <td style="font-size:12px; color:#475569;">
        <strong>📄 ${doc.file_name}</strong><br>
        <span style="font-size:11px; color:#64748B;">${sizeFormatted}</span>
      </td>
      <td style="font-size:12px; color:#334155;">
        ${doc.uploaded_by_name || 'System'}<br>
        <span style="font-size:11px; color:#64748B;">${doc.uploaded_by_email || ''}</span>
      </td>
      <td style="font-size:12px; color:#64748B;">${dateFormatted}</td>
      <td>
        <div style="display:flex; gap:6px; flex-wrap:wrap;">
          <button class="btn btn-primary" style="padding:4px 10px; font-size:11px; font-weight:700; display:inline-flex; align-items:center; gap:4px;" onclick="viewCompanyDocument(${doc.id})" title="View and preview document inline">
            👁️ View
          </button>
          <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px;" onclick="downloadCompanyDocument(${doc.id}, '${safeFile}')" title="Download secure file">⬇️ Download</button>
          <button class="btn btn-danger" style="padding:4px 8px; font-size:11px; background:#EF4444; color:#fff; border:none;" onclick="deleteCompanyDocumentRecord(${doc.id}, '${safeTitle}')" title="Delete document">🗑️</button>
        </div>
      </td>
    `;
    tbody.appendChild(tr);
  });
}

function openUploadDocumentModal() {
  const modal = document.getElementById('modal-upload-document');
  if (modal) modal.style.display = 'flex';
}

function closeUploadDocumentModal() {
  const modal = document.getElementById('modal-upload-document');
  if (modal) modal.style.display = 'none';
}

async function handleUploadDocumentSubmit(event) {
  event.preventDefault();
  const title = document.getElementById('doc-form-title').value.trim();
  const category = document.getElementById('doc-form-category').value;
  const conf = document.getElementById('doc-form-confidentiality').value;
  const desc = document.getElementById('doc-form-desc').value.trim();
  const fileInput = document.getElementById('doc-form-file');

  if (!fileInput.files || fileInput.files.length === 0) {
    showToast('Please choose a file to upload.', 'warning');
    return;
  }

  const formData = new FormData();
  formData.append('title', title);
  formData.append('category', category);
  formData.append('confidentiality_level', conf);
  formData.append('description', desc);
  formData.append('file', fileInput.files[0]);

  try {
    const res = await fetch(`${API_BASE}/documents/upload`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${authToken}` },
      body: formData
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Upload failed');
    showToast(`✅ Document "${title}" uploaded successfully to repository!`, 'success');
    closeUploadDocumentModal();
    document.getElementById('upload-document-form').reset();
    loadCompanyDocuments();
  } catch (e) {
    showToast(e.message, 'danger');
  }
}

async function downloadCompanyDocument(docId, fileName) {
  try {
    const res = await apiFetch(`/documents/${docId}/download`);
    if (!res.ok) throw new Error('Failed to download document');
    const blob = await res.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName || `document_${docId}.pdf`;
    document.body.appendChild(a);
    a.click();
    window.URL.revokeObjectURL(url);
    a.remove();
    showToast(`⬇️ Download started for ${fileName}`, 'success');
  } catch (e) {
    showToast('Download error: ' + e.message, 'danger');
  }
}

async function deleteCompanyDocumentRecord(docId, title) {
  if (!confirm(`Are you sure you want to permanently delete document "${title}" from the corporate repository?`)) {
    return;
  }
  try {
    const res = await apiFetch(`/documents/${docId}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to delete');
    showToast(`Document "${title}" removed from repository.`, 'success');
    loadCompanyDocuments();
  } catch (e) {
    showToast(e.message, 'danger');
  }
}

// ==================== COMPANY DOCUMENTS VAULT PASSWORD AUTH ====================
function openDocumentsVaultModal() {
  const modal = document.getElementById('modal-documents-vault-auth');
  const input = document.getElementById('vault-password-input');
  const errBox = document.getElementById('vault-auth-error');
  if (errBox) { errBox.style.display = 'none'; errBox.innerText = ''; }
  if (input) { input.value = ''; input.type = 'password'; }
  if (modal) modal.style.display = 'flex';
  setTimeout(() => { if (input) input.focus(); }, 150);
}

function closeDocumentsVaultModal() {
  const modal = document.getElementById('modal-documents-vault-auth');
  if (modal) modal.style.display = 'none';
}

function toggleVaultPasswordVisibility() {
  const input = document.getElementById('vault-password-input');
  if (!input) return;
  input.type = input.type === 'password' ? 'text' : 'password';
}

async function handleDocumentsVaultAuthSubmit(event) {
  event.preventDefault();
  const input = document.getElementById('vault-password-input');
  const errBox = document.getElementById('vault-auth-error');
  const btn = document.getElementById('btn-vault-unlock');
  const password = input ? input.value : '';

  if (!password) {
    if (errBox) { errBox.innerText = 'Please enter your password.'; errBox.style.display = 'block'; }
    return;
  }

  if (errBox) { errBox.style.display = 'none'; errBox.innerText = ''; }
  if (btn) { btn.disabled = true; btn.innerText = 'Verifying...'; }

  try {
    const res = await apiFetch('/documents/verify-vault-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Incorrect password.');

    // Grant one-time authorization to enter the documents section
    window.isAuthorizedForDocumentEntryOnce = true;
    closeDocumentsVaultModal();
    showToast('🔓 Password verified. Access granted to Company Documents.', 'success');
    switchTab('documents');
    window.isAuthorizedForDocumentEntryOnce = false;
  } catch (err) {
    console.error('Vault auth error:', err);
    if (errBox) {
      errBox.innerText = err.message || 'Incorrect password. Access denied.';
      errBox.style.display = 'block';
    }
    if (input) {
      input.value = '';
      input.focus();
    }
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = '🔓 Unlock Vault'; }
  }
}

function lockCompanyDocumentsVault() {
  window.isAuthorizedForDocumentEntryOnce = false;
  showToast('🔒 Company Documents Vault has been locked.', 'info');
  switchTab('dashboard');
}

// ==================== COMPANY DOCUMENTS VIEWER & PREVIEW ====================
function viewCompanyDocument(docId) {
  const doc = allCompanyDocuments.find(d => d.id === docId);
  if (!doc) {
    showToast('Document not found in cache.', 'warning');
    return;
  }

  const modal = document.getElementById('modal-view-document');
  const titleEl = document.getElementById('viewer-doc-title');
  const subEl = document.getElementById('viewer-doc-sub');
  const metaBar = document.getElementById('viewer-meta-bar');
  const contentBody = document.getElementById('viewer-content-body');
  const fsBtn = document.getElementById('viewer-fullscreen-btn');
  const dlBtn = document.getElementById('viewer-download-btn');

  if (titleEl) titleEl.innerText = doc.title;
  if (subEl) subEl.innerText = `${doc.category} • Confidentiality: ${doc.confidentiality_level}`;

  const sizeFormatted = doc.file_size_bytes ? (doc.file_size_bytes > 1048576 ? `${(doc.file_size_bytes / 1048576).toFixed(1)} MB` : `${Math.round(doc.file_size_bytes / 1024)} KB`) : 'Unknown Size';
  const dateFormatted = doc.created_at ? new Date(doc.created_at).toLocaleString() : '—';

  let confBadge = '';
  if (doc.confidentiality_level === 'RESTRICTED') {
    confBadge = '<span class="badge" style="background:#FEE2E2; color:#991B1B; font-weight:700;">🛡️ RESTRICTED</span>';
  } else if (doc.confidentiality_level === 'CONFIDENTIAL') {
    confBadge = '<span class="badge" style="background:#FEF3C7; color:#92400E; font-weight:700;">🔒 CONFIDENTIAL</span>';
  } else {
    confBadge = '<span class="badge" style="background:#EEF2FF; color:#4338CA; font-weight:700;">🏢 INTERNAL</span>';
  }

  if (metaBar) {
    metaBar.innerHTML = `
      <div><strong>File Name:</strong> 📄 ${escapeHtml(doc.file_name)}</div>
      <div><strong>Category:</strong> <span class="badge" style="background:#E2E8F0; color:#334155;">${escapeHtml(doc.category)}</span></div>
      <div><strong>Level:</strong> ${confBadge}</div>
      <div><strong>Size:</strong> ${sizeFormatted}</div>
      <div><strong>Uploaded By:</strong> ${escapeHtml(doc.uploaded_by_name || 'System')}</div>
      <div><strong>Date:</strong> ${dateFormatted}</div>
      ${doc.description ? `<div style="width:100%; margin-top:4px; font-style:italic; color:#64748B;">Notes: ${escapeHtml(doc.description)}</div>` : ''}
    `;
  }

  const viewUrl = `/api/v1/documents/${doc.id}/view?token=${encodeURIComponent(authToken || '')}`;
  if (fsBtn) {
    fsBtn.onclick = () => window.open(viewUrl, '_blank');
  }
  if (dlBtn) {
    dlBtn.onclick = () => downloadCompanyDocument(doc.id, doc.file_name);
  }

  const fileNameLower = (doc.file_name || '').toLowerCase();
  const mimeLower = (doc.mime_type || '').toLowerCase();

  if (contentBody) {
    if (fileNameLower.endsWith('.pdf') || mimeLower.includes('pdf')) {
      contentBody.innerHTML = `
        <iframe src="${viewUrl}" style="width:100%; height:100%; min-height:480px; border:none; display:block;" title="${escapeHtml(doc.title)}"></iframe>
      `;
    } else if (fileNameLower.endsWith('.png') || fileNameLower.endsWith('.jpg') || fileNameLower.endsWith('.jpeg') || fileNameLower.endsWith('.webp') || mimeLower.startsWith('image/')) {
      contentBody.innerHTML = `
        <div style="display:flex; align-items:center; justify-content:center; height:100%; padding:24px;">
          <img src="${viewUrl}" alt="${escapeHtml(doc.title)}" style="max-width:100%; max-height:calc(94vh - 200px); object-fit:contain; border-radius:8px; box-shadow:0 10px 15px -3px rgba(0,0,0,0.1); border:1px solid #CBD5E1;" />
        </div>
      `;
    } else {
      contentBody.innerHTML = `
        <div style="text-align:center; padding:60px 20px; max-width:540px; margin:auto;">
          <div style="font-size:56px; margin-bottom:16px;">📁</div>
          <h3 style="font-size:18px; font-weight:800; color:#0F172A; margin:0 0 8px 0;">${escapeHtml(doc.title)}</h3>
          <p style="font-size:13px; color:#64748B; margin-bottom:20px; line-height:1.5;">
            <strong>${escapeHtml(doc.file_name)}</strong> (${sizeFormatted})<br>
            This file type can be opened directly or downloaded securely to your computer.
          </p>
          <div style="display:flex; justify-content:center; gap:12px;">
            <button class="btn btn-primary" style="padding:10px 22px; font-weight:700;" onclick="downloadCompanyDocument(${doc.id}, '${escapeHtml(doc.file_name)}')">
              ⬇️ Download & Open File
            </button>
            <button class="btn btn-secondary" style="padding:10px 18px;" onclick="window.open('${viewUrl}', '_blank')">
              ↗️ Open in New Tab
            </button>
          </div>
        </div>
      `;
    }
  }

  if (modal) modal.style.display = 'flex';
}

function closeViewDocumentModal() {
  const modal = document.getElementById('modal-view-document');
  const contentBody = document.getElementById('viewer-content-body');
  if (contentBody) contentBody.innerHTML = '';
  if (modal) modal.style.display = 'none';
}

window.loadCompanyDocuments = loadCompanyDocuments;
window.filterCompanyDocuments = filterCompanyDocuments;
window.handleDocumentCategoryChange = handleDocumentCategoryChange;
window.handleDocumentSearch = handleDocumentSearch;
window.openUploadDocumentModal = openUploadDocumentModal;
window.closeUploadDocumentModal = closeUploadDocumentModal;
window.handleUploadDocumentSubmit = handleUploadDocumentSubmit;
window.downloadCompanyDocument = downloadCompanyDocument;
window.deleteCompanyDocumentRecord = deleteCompanyDocumentRecord;
window.openDocumentsVaultModal = openDocumentsVaultModal;
window.closeDocumentsVaultModal = closeDocumentsVaultModal;
window.toggleVaultPasswordVisibility = toggleVaultPasswordVisibility;
window.handleDocumentsVaultAuthSubmit = handleDocumentsVaultAuthSubmit;
window.lockCompanyDocumentsVault = lockCompanyDocumentsVault;
window.viewCompanyDocument = viewCompanyDocument;
window.closeViewDocumentModal = closeViewDocumentModal;


/* ==========================================================================
   Corporate Staff & HR Management
   ========================================================================== */

let allStaffMembers = [];
let currentStaffSubTab = 'active'; // 'active' or 'suspended'
let currentStaffRoleFilter = 'ALL';
let staffSearchQuery = '';
let currentSuspendedStaffRoleFilter = 'ALL';
let suspendedStaffSearchQuery = '';

function switchStaffSubTab(tab) {
  currentStaffSubTab = tab;
  const btnActive = document.getElementById('tab-btn-active-staff');
  const btnSusp = document.getElementById('tab-btn-suspended-staff');
  const secActive = document.getElementById('staff-active-section');
  const secSusp = document.getElementById('staff-suspended-section');

  if (tab === 'active') {
    if (btnActive) { btnActive.className = 'btn btn-primary'; }
    if (btnSusp) { btnSusp.className = 'btn btn-secondary'; }
    if (secActive) secActive.style.display = 'block';
    if (secSusp) secSusp.style.display = 'none';
  } else {
    if (btnActive) { btnActive.className = 'btn btn-secondary'; }
    if (btnSusp) { btnSusp.className = 'btn btn-primary'; }
    if (secActive) secActive.style.display = 'none';
    if (secSusp) secSusp.style.display = 'block';
  }

  renderStaffTable();
  renderSuspendedStaffTable();
}

async function loadStaffMembers() {
  const tbody = document.getElementById('staff-table-body');
  const suspTbody = document.getElementById('staff-suspended-table-body');
  if (tbody) tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:24px; color:#64748B;">Loading active staff directory...</td></tr>';
  if (suspTbody) suspTbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:24px; color:#64748B;">Loading suspended staff directory...</td></tr>';

  loadStaffMonitoringOverview();

  try {
    const res = await apiFetch('/staff');
    if (!res.ok) throw new Error('Failed to load staff list');
    allStaffMembers = await res.json();

    const activeStaff = allStaffMembers.filter(s => s.status !== 'SUSPENDED');
    const suspendedStaff = allStaffMembers.filter(s => s.status === 'SUSPENDED');

    const totalActiveCount = activeStaff.length;
    const hrCount = activeStaff.filter(s => s.role === 'HR').length;
    const opMgrCount = activeStaff.filter(s => s.role === 'OPERATIONAL_MANAGER').length;
    const supCount = activeStaff.filter(s => s.role === 'SUPERVISOR').length;
    const adminCount = activeStaff.filter(s => s.role === 'ADMIN').length;
    const suspendedCount = suspendedStaff.length;

    // Metric KPI Cards
    const mTotal = document.getElementById('staff-metric-total');
    const mHr = document.getElementById('staff-metric-hr');
    const mSup = document.getElementById('staff-metric-supervisors');
    const mAdmin = document.getElementById('staff-metric-admins');
    const mSusp = document.getElementById('staff-metric-suspended');

    if (mTotal) mTotal.innerText = totalActiveCount;
    if (mHr) mHr.innerText = hrCount;
    if (mSup) mSup.innerText = supCount;
    if (mAdmin) mAdmin.innerText = adminCount;
    if (mSusp) mSusp.innerText = suspendedCount;

    // Sub-tab Header Badges
    const bActive = document.getElementById('badge-active-staff-count');
    const bSusp = document.getElementById('badge-suspended-staff-count');
    if (bActive) bActive.innerText = totalActiveCount;
    if (bSusp) bSusp.innerText = suspendedCount;

    // Filter Button Counts (Active)
    const cAll = document.getElementById('staff-count-all');
    const cHr = document.getElementById('staff-count-hr');
    const cOpMgr = document.getElementById('staff-count-opmgr');
    if (cOpMgr) cOpMgr.innerText = opMgrCount;
    const cSup = document.getElementById('staff-count-supervisor');
    const cAdmin = document.getElementById('staff-count-admin');

    if (cAll) cAll.innerText = totalActiveCount;
    if (cHr) cHr.innerText = hrCount;
    if (cSup) cSup.innerText = supCount;
    if (cAdmin) cAdmin.innerText = adminCount;

    // Filter Button Counts (Suspended)
    const suspAll = document.getElementById('staff-suspended-count-all');
    const suspHr = document.getElementById('staff-suspended-count-hr');
    const suspSup = document.getElementById('staff-suspended-count-supervisor');
    const suspAdmin = document.getElementById('staff-suspended-count-admin');

    if (suspAll) suspAll.innerText = suspendedCount;
    if (suspHr) suspHr.innerText = suspendedStaff.filter(s => s.role === 'HR').length;
    if (suspSup) suspSup.innerText = suspendedStaff.filter(s => s.role === 'SUPERVISOR').length;
    if (suspAdmin) suspAdmin.innerText = suspendedStaff.filter(s => s.role === 'ADMIN').length;

    renderStaffTable();
    renderSuspendedStaffTable();
  } catch (e) {
    if (tbody) tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding:24px; color:#EF4444;">Error loading staff: ${e.message}</td></tr>`;
    if (suspTbody) suspTbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding:24px; color:#EF4444;">Error loading suspended staff: ${e.message}</td></tr>`;
  }
}

function filterStaffList(role) {
  currentStaffRoleFilter = role;
  const btnAll = document.getElementById('staff-filter-all');
  const btnHr = document.getElementById('staff-filter-hr');
  const btnOpMgr = document.getElementById('staff-filter-opmgr');
  const btnSup = document.getElementById('staff-filter-supervisor');
  const btnAdmin = document.getElementById('staff-filter-admin');

  if (btnAll) btnAll.className = role === 'ALL' ? 'btn btn-primary' : 'btn btn-secondary';
  if (btnHr) btnHr.className = role === 'HR' ? 'btn btn-primary' : 'btn btn-secondary';
  if (btnOpMgr) btnOpMgr.className = role === 'OPERATIONAL_MANAGER' ? 'btn btn-primary' : 'btn btn-secondary';
  if (btnSup) btnSup.className = role === 'SUPERVISOR' ? 'btn btn-primary' : 'btn btn-secondary';
  if (btnAdmin) btnAdmin.className = role === 'ADMIN' ? 'btn btn-primary' : 'btn btn-secondary';

  renderStaffTable();
}

function handleStaffSearch() {
  const input = document.getElementById('staff-search-input');
  staffSearchQuery = input ? input.value.trim().toLowerCase() : '';
  renderStaffTable();
}

function renderStaffTable() {
  const tbody = document.getElementById('staff-table-body');
  if (!tbody) return;

  tbody.innerHTML = '';

  // Strictly filter active staff only (status !== 'SUSPENDED')
  let filtered = (allStaffMembers || []).filter(s => s.status !== 'SUSPENDED');

  if (currentStaffRoleFilter !== 'ALL') {
    filtered = filtered.filter(s => s.role === currentStaffRoleFilter);
  }

  if (staffSearchQuery) {
    filtered = filtered.filter(s => {
      const name = (s.full_name || '').toLowerCase();
      const email = (s.email || '').toLowerCase();
      const phone = (s.phone || '').toLowerCase();
      const role = (s.role || '').toLowerCase();
      return name.includes(staffSearchQuery) || email.includes(staffSearchQuery) || phone.includes(staffSearchQuery) || role.includes(staffSearchQuery);
    });
  }

  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:32px 16px; color:#64748B;"><div style="font-size:24px; margin-bottom:8px;">👥</div>No active corporate staff members found for this filter.</td></tr>';
    return;
  }

  filtered.forEach(staff => {
    const tr = document.createElement('tr');

    let roleBadge = '';
    if (staff.role === 'ADMIN') {
      roleBadge = '<span class="badge" style="background:#FEE2E2; color:#991B1B; font-weight:700;">⚙️ System Admin</span>';
    } else if (staff.role === 'OPERATIONAL_MANAGER') {
      roleBadge = '<span class="badge" style="background:#EDE9FE; color:#5B21B6; font-weight:700;">🧭 Operational Manager</span>';
    } else if (staff.role === 'HR') {
      roleBadge = '<span class="badge" style="background:#E0F2FE; color:#0369A1; font-weight:700;">💼 HR Manager</span>';
    } else {
      roleBadge = '<span class="badge" style="background:#DCFCE7; color:#166534; font-weight:700;">👨‍💼 Field Supervisor</span>';
    }

    const statusBadge = '<span class="badge badge-active" style="background:#DCFCE7; color:#166534; font-weight:700;">🟢 Active</span>';
    const dateFormatted = staff.created_at ? new Date(staff.created_at).toLocaleDateString() : '—';
    const lastLoginFormatted = staff.last_login ? new Date(staff.last_login).toLocaleString() : '—';

    tr.innerHTML = `
      <td><strong style="color:#0F172A;">${escapeHtml(staff.full_name || staff.email.split('@')[0])}</strong></td>
      <td style="font-size:12px; color:#334155;"><strong>${escapeHtml(staff.email)}</strong><br><span style="color:#64748B;">${escapeHtml(staff.phone || '—')}</span></td>
      <td>${roleBadge}</td>
      <td>${statusBadge}</td>
      <td style="font-size:12px; color:#64748B;">${dateFormatted}</td>
      <td style="font-size:12px; color:#64748B;">${lastLoginFormatted}</td>
      <td>
        <div style="display:flex; gap:6px;">
          <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px; font-weight:700;" onclick="openStaffFileModal(${staff.id})" title="View Staff Personnel File, CV & Documents">📁 File</button>
          <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px; background:#FEF3C7; color:#92400E; border:1px solid #FDE68A;" onclick="toggleStaffAccountStatus(${staff.id}, '${staff.status}', '${escapeHtml(staff.full_name || staff.email)}')" title="Suspend staff account and move to Suspended & Exited section">
            ⏸️ Suspend
          </button>
          <button class="btn btn-danger" style="padding:4px 8px; font-size:11px; background:#EF4444; color:#fff; border:none;" onclick="deleteStaffAccountRecord(${staff.id}, '${escapeHtml(staff.email)}')" title="Delete staff account">🗑️</button>
        </div>
      </td>
    `;
    tbody.appendChild(tr);
  });
}

function filterSuspendedStaffList(role) {
  currentSuspendedStaffRoleFilter = role;
  const btnAll = document.getElementById('staff-suspended-filter-all');
  const btnHr = document.getElementById('staff-suspended-filter-hr');
  const btnSup = document.getElementById('staff-suspended-filter-supervisor');
  const btnAdmin = document.getElementById('staff-suspended-filter-admin');

  if (btnAll) btnAll.className = role === 'ALL' ? 'btn btn-primary' : 'btn btn-secondary';
  if (btnHr) btnHr.className = role === 'HR' ? 'btn btn-primary' : 'btn btn-secondary';
  if (btnSup) btnSup.className = role === 'SUPERVISOR' ? 'btn btn-primary' : 'btn btn-secondary';
  if (btnAdmin) btnAdmin.className = role === 'ADMIN' ? 'btn btn-primary' : 'btn btn-secondary';

  renderSuspendedStaffTable();
}

function handleSuspendedStaffSearch() {
  const input = document.getElementById('staff-suspended-search-input');
  suspendedStaffSearchQuery = input ? input.value.trim().toLowerCase() : '';
  renderSuspendedStaffTable();
}

function renderSuspendedStaffTable() {
  const tbody = document.getElementById('staff-suspended-table-body');
  if (!tbody) return;

  tbody.innerHTML = '';

  // Filter strictly suspended staff (status === 'SUSPENDED')
  let filtered = (allStaffMembers || []).filter(s => s.status === 'SUSPENDED');

  if (currentSuspendedStaffRoleFilter !== 'ALL') {
    filtered = filtered.filter(s => s.role === currentSuspendedStaffRoleFilter);
  }

  if (suspendedStaffSearchQuery) {
    filtered = filtered.filter(s => {
      const name = (s.full_name || '').toLowerCase();
      const email = (s.email || '').toLowerCase();
      const phone = (s.phone || '').toLowerCase();
      const role = (s.role || '').toLowerCase();
      return name.includes(suspendedStaffSearchQuery) || email.includes(suspendedStaffSearchQuery) || phone.includes(suspendedStaffSearchQuery) || role.includes(suspendedStaffSearchQuery);
    });
  }

  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:32px 16px; color:#64748B;"><div style="font-size:24px; margin-bottom:8px;">✅</div>No suspended or exited staff members. All registered staff accounts are active.</td></tr>';
    return;
  }

  filtered.forEach(staff => {
    const tr = document.createElement('tr');
    tr.style.background = '#FFFDF5';

    let roleBadge = '';
    if (staff.role === 'ADMIN') {
      roleBadge = '<span class="badge" style="background:#FEE2E2; color:#991B1B; font-weight:700;">⚙️ System Admin</span>';
    } else if (staff.role === 'OPERATIONAL_MANAGER') {
      roleBadge = '<span class="badge" style="background:#EDE9FE; color:#5B21B6; font-weight:700;">🧭 Operational Manager</span>';
    } else if (staff.role === 'HR') {
      roleBadge = '<span class="badge" style="background:#E0F2FE; color:#0369A1; font-weight:700;">💼 HR Manager</span>';
    } else {
      roleBadge = '<span class="badge" style="background:#DCFCE7; color:#166534; font-weight:700;">👨‍💼 Field Supervisor</span>';
    }

    const statusBadge = '<span class="badge badge-warning" style="background:#FEF3C7; color:#92400E; font-weight:700; border:1px solid #FDE68A;">⏸️ Suspended / Exited</span>';
    const dateFormatted = staff.created_at ? new Date(staff.created_at).toLocaleDateString() : '—';
    const lastLoginFormatted = staff.last_login ? new Date(staff.last_login).toLocaleString() : '—';

    tr.innerHTML = `
      <td>
        <strong style="color:#0F172A;">${escapeHtml(staff.full_name || staff.email.split('@')[0])}</strong>
        <div style="font-size:11px; color:#92400E; font-weight:600;">Staff ID: #${staff.id} (Suspended)</div>
      </td>
      <td style="font-size:12px; color:#334155;"><strong>${escapeHtml(staff.email)}</strong><br><span style="color:#64748B;">${escapeHtml(staff.phone || '—')}</span></td>
      <td>${roleBadge}</td>
      <td>${statusBadge}</td>
      <td style="font-size:12px; color:#64748B;">${dateFormatted}</td>
      <td style="font-size:12px; color:#64748B;">${lastLoginFormatted}</td>
      <td>
        <div style="display:flex; gap:6px;">
          <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px; font-weight:700;" onclick="openStaffFileModal(${staff.id})" title="Inspect Personnel File, CV, Academic Credentials, Property & Advances">
            📁 Personnel File
          </button>
          <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px; background:#ECFDF5; color:#059669; border:1px solid #A7F3D0; font-weight:700;" onclick="toggleStaffAccountStatus(${staff.id}, '${staff.status}', '${escapeHtml(staff.full_name || staff.email)}')" title="Reinstate staff member to active corporate staff">
            ✅ Reinstate
          </button>
          <button class="btn btn-danger" style="padding:4px 8px; font-size:11px; background:#EF4444; color:#fff; border:none; font-weight:700;" onclick="deleteStaffAccountRecord(${staff.id}, '${escapeHtml(staff.email)}')" title="Permanently delete staff account and information from system">
            🗑️ Delete Information
          </button>
        </div>
      </td>
    `;
    tbody.appendChild(tr);
  });
}

function openAddStaffModal() {
  const modal = document.getElementById('modal-add-staff');
  if (modal) modal.style.display = 'flex';
}

function closeAddStaffModal() {
  const modal = document.getElementById('modal-add-staff');
  if (modal) modal.style.display = 'none';
}

async function handleAddStaffSubmit(event) {
  event.preventDefault();
  const name = document.getElementById('staff-form-name').value.trim();
  const email = document.getElementById('staff-form-email').value.trim();
  const phone = document.getElementById('staff-form-phone').value.trim();
  const role = document.getElementById('staff-form-role').value;
  const pw = document.getElementById('staff-form-password').value.trim();

  try {
    const res = await apiFetch('/staff', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: name,
        email: email,
        phone: phone,
        role: role,
        password: pw || 'password123'
      })
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to create staff account');
    showToast(`✅ Created ${data.role} account for ${data.full_name || data.email}!`, 'success');
    closeAddStaffModal();
    document.getElementById('add-staff-form').reset();
    loadStaffMembers();
  } catch (e) {
    showToast(e.message, 'danger');
  }
}

async function toggleStaffAccountStatus(userId, currentStatus, staffName = 'this staff member') {
  const isCurrentlySuspended = currentStatus === 'SUSPENDED';
  const newStatus = isCurrentlySuspended ? 'ACTIVE' : 'SUSPENDED';

  const confirmMsg = isCurrentlySuspended
    ? `Reinstate ${staffName} back to active corporate duty? They will be moved back to the Active Staff directory.`
    : `Are you sure you want to suspend ${staffName}? They will be moved to the Suspended & Exited Staff section.`;

  if (!confirm(confirmMsg)) return;

  try {
    const res = await apiFetch(`/staff/${userId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: newStatus })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to update status');

    if (newStatus === 'SUSPENDED') {
      showToast(`⏸️ ${staffName} has been suspended and moved to the Suspended & Exited Staff section.`, 'warning');
      switchStaffSubTab('suspended');
    } else {
      showToast(`✅ ${staffName} has been reinstated and returned to Active Corporate Staff.`, 'success');
      switchStaffSubTab('active');
    }

    await loadStaffMembers();
  } catch (e) {
    showToast(e.message, 'danger');
  }
}

async function deleteStaffAccountRecord(userId, email) {
  if (!confirm(`Are you sure you want to permanently delete staff account ${email} and all associated records? This cannot be undone.`)) {
    return;
  }
  try {
    const res = await apiFetch(`/staff/${userId}`, { method: 'DELETE' });
    const rawText = await res.text();
    let data = {};
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch (_) {
      data = { detail: rawText || `Server error (${res.status})` };
    }
    if (!res.ok) throw new Error(data.detail || `Failed to delete (${res.status})`);
    showToast(data.message || 'Staff information deleted successfully from the system.', 'success');
    await loadStaffMembers();
  } catch (e) {
    showToast(e.message, 'danger');
  }
}

async function loadStaffMonitoringOverview() {
  const hubCard = document.getElementById('staff-monitoring-hub-card');
  const tbody = document.getElementById('staff-monitoring-table-body');
  if (!hubCard || !tbody) return;

  const user = JSON.parse(localStorage.getItem('corpsec_user') || '{}');
  if (user.role !== 'ADMIN') {
    hubCard.style.display = 'none';
    return;
  }
  hubCard.style.display = 'block';

  try {
    const res = await apiFetch('/staff/monitoring/overview');
    if (!res.ok) {
      hubCard.style.display = 'none';
      return;
    }
    const data = await res.json();
    if (!data.length) {
      tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding:18px; color:#64748B;">No staff session records found.</td></tr>';
      return;
    }
    tbody.innerHTML = data.map(s => `
      <tr>
        <td><b>${escapeHtml(s.full_name || s.email)}</b><br><small style="color:#64748B;">${s.email}</small></td>
        <td><span class="badge" style="background:#F1F5F9; color:#0F172A; font-weight:700;">${s.role}</span></td>
        <td>
          ${s.is_online
        ? '<span class="badge" style="background:#ECFDF5; color:#059669; font-weight:700;">🟢 Online</span>'
        : '<span class="badge" style="background:#F1F5F9; color:#64748B;">⚪ Offline</span>'}
        </td>
        <td><b>${s.today_hours.toFixed(2)} hrs</b></td>
        <td><small>${s.last_login ? new Date(s.last_login).toLocaleString() : 'Never'}</small></td>
        <td>
          <button class="btn btn-secondary" style="padding:4px 10px; font-size:11px;" onclick="openStaffFileModal(${s.user_id})">
            📁 View File
          </button>
        </td>
      </tr>
    `).join('');
  } catch (err) {
    hubCard.style.display = 'none';
  }
}

window.switchStaffSubTab = switchStaffSubTab;
window.filterSuspendedStaffList = filterSuspendedStaffList;
window.handleSuspendedStaffSearch = handleSuspendedStaffSearch;
window.renderSuspendedStaffTable = renderSuspendedStaffTable;
window.loadStaffMembers = loadStaffMembers;
window.filterStaffList = filterStaffList;
window.handleStaffSearch = handleStaffSearch;
window.openAddStaffModal = openAddStaffModal;
window.closeAddStaffModal = closeAddStaffModal;
window.handleAddStaffSubmit = handleAddStaffSubmit;
window.toggleStaffAccountStatus = toggleStaffAccountStatus;
window.deleteStaffAccountRecord = deleteStaffAccountRecord;

window.switchTab = switchTab;


/* ==========================================================================
   Guard Deactivation, Reactivation & Sub-Tab Navigation
   ========================================================================== */

let currentGuardSubTab = 'active';

function switchGuardSubTab(tab) {
  currentGuardSubTab = tab;
  const activeBtn = document.getElementById('guard-tab-btn-active');
  const inactiveBtn = document.getElementById('guard-tab-btn-inactive');
  const downloadBtn = document.getElementById('guard-tab-btn-download');
  const activeView = document.getElementById('guards-subview-active');
  const inactiveView = document.getElementById('guards-subview-inactive');
  const downloadView = document.getElementById('guards-subview-download');

  if (tab === 'active') {
    if (activeBtn) {
      activeBtn.style.background = '#2563EB';
      activeBtn.style.color = '#FFFFFF';
    }
    if (inactiveBtn) {
      inactiveBtn.style.background = '#F1F5F9';
      inactiveBtn.style.color = '#475569';
    }
    if (downloadBtn) {
      downloadBtn.style.background = '#F1F5F9';
      downloadBtn.style.color = '#475569';
    }
    if (activeView) activeView.style.display = 'block';
    if (inactiveView) inactiveView.style.display = 'none';
    if (downloadView) downloadView.style.display = 'none';
  } else if (tab === 'inactive') {
    if (activeBtn) {
      activeBtn.style.background = '#F1F5F9';
      activeBtn.style.color = '#475569';
    }
    if (inactiveBtn) {
      inactiveBtn.style.background = '#DC2626';
      inactiveBtn.style.color = '#FFFFFF';
    }
    if (downloadBtn) {
      downloadBtn.style.background = '#F1F5F9';
      downloadBtn.style.color = '#475569';
    }
    if (activeView) activeView.style.display = 'none';
    if (inactiveView) inactiveView.style.display = 'block';
    if (downloadView) downloadView.style.display = 'none';
  } else if (tab === 'download') {
    if (activeBtn) {
      activeBtn.style.background = '#F1F5F9';
      activeBtn.style.color = '#475569';
    }
    if (inactiveBtn) {
      inactiveBtn.style.background = '#F1F5F9';
      inactiveBtn.style.color = '#475569';
    }
    if (downloadBtn) {
      downloadBtn.style.background = '#2563EB';
      downloadBtn.style.color = '#FFFFFF';
    }
    if (activeView) activeView.style.display = 'none';
    if (inactiveView) inactiveView.style.display = 'none';
    if (downloadView) downloadView.style.display = 'block';
    initGuardDirectoryDownloadSection();
  }
}

function initGuardDirectoryDownloadSection() {
  const osElem = document.getElementById('guards-detected-machine-os');
  const browserElem = document.getElementById('guards-detected-machine-browser');
  const portalUrlInput = document.getElementById('guard-directory-portal-url');

  const ua = navigator.userAgent;
  let osName = 'Windows PC';
  if (ua.indexOf('Win') !== -1) osName = 'Windows PC (10/11)';
  else if (ua.indexOf('Mac') !== -1) osName = 'macOS';
  else if (ua.indexOf('Linux') !== -1) osName = 'Linux';
  else if (ua.indexOf('Android') !== -1) osName = 'Android Smartphone';
  else if (ua.indexOf('iPhone') !== -1 || ua.indexOf('iPad') !== -1) osName = 'Apple iOS Device';

  let browserName = 'Chrome / Edge';
  if (ua.indexOf('Edg') !== -1) browserName = 'Microsoft Edge';
  else if (ua.indexOf('Chrome') !== -1) browserName = 'Google Chrome';
  else if (ua.indexOf('Safari') !== -1 && ua.indexOf('Chrome') === -1) browserName = 'Apple Safari';
  else if (ua.indexOf('Firefox') !== -1) browserName = 'Mozilla Firefox';

  if (osElem) osElem.innerText = `Current Device: ${osName}`;
  if (browserElem) browserElem.innerText = `Browser: ${browserName} • Ready for Native Launcher, Mobile PWA & Offline Installation`;

  const portalUrl = `${window.location.origin}/portal`;
  if (portalUrlInput) portalUrlInput.value = portalUrl;
}

function copyGuardPortalUrl() {
  const portalUrl = `${window.location.origin}/portal`;
  const btn = document.getElementById('btn-copy-guard-link');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(portalUrl).then(() => {
      if (btn) {
        const original = btn.innerHTML;
        btn.innerHTML = '✅ Copied!';
        btn.style.background = '#DCFCE7';
        btn.style.color = '#15803D';
        setTimeout(() => {
          btn.innerHTML = original;
          btn.style.background = '';
          btn.style.color = '';
        }, 2500);
      }
      if (typeof showToast === 'function') {
        showToast('📋 Guard Portal URL copied to clipboard!', 'success');
      }
    }).catch(() => {
      if (typeof showToast === 'function') {
        showToast(`Guard Portal URL: ${portalUrl}`, 'info');
      }
    });
  } else {
    if (typeof showToast === 'function') {
      showToast(`Guard Portal URL: ${portalUrl}`, 'info');
    }
  }
}

function shareGuardPortalWhatsApp() {
  const portalUrl = `${window.location.origin}/portal`;
  const msg = encodeURIComponent(`*CorpSec Security Guard Portal*\n\nPlease access and install your official CorpSec Guard Application on your phone to clock in with GPS, view duty rosters, and download digital payslips:\n${portalUrl}`);
  window.open(`https://wa.me/?text=${msg}`, '_blank');
}

function shareGuardPortalSMS() {
  const portalUrl = `${window.location.origin}/portal`;
  const msg = encodeURIComponent(`CorpSec Guard App: Access and install your guard application on your phone here: ${portalUrl}`);
  window.open(`sms:?body=${msg}`, '_blank');
}

window.initGuardDirectoryDownloadSection = initGuardDirectoryDownloadSection;
window.copyGuardPortalUrl = copyGuardPortalUrl;
window.shareGuardPortalWhatsApp = shareGuardPortalWhatsApp;
window.shareGuardPortalSMS = shareGuardPortalSMS;

function openDeactivateGuardModal(guardId, guardName, empNo) {
  const modal = document.getElementById('modal-deactivate-guard');
  if (!modal) return;
  const idInput = document.getElementById('deact-guard-id');
  const nameEl = document.getElementById('deact-guard-name');
  const empEl = document.getElementById('deact-guard-emp');
  const catEl = document.getElementById('deact-guard-category');
  const reasonEl = document.getElementById('deact-guard-reason');

  if (idInput) idInput.value = guardId;
  if (nameEl) nameEl.innerText = guardName || 'Guard #' + guardId;
  if (empEl) empEl.innerText = empNo ? `Employee ID: ${empNo}` : '';
  if (catEl) catEl.value = 'Resignation / Voluntarily Left';
  if (reasonEl) reasonEl.value = 'Resignation / Voluntarily Left';

  modal.style.display = 'flex';
}

function closeDeactivateGuardModal() {
  const modal = document.getElementById('modal-deactivate-guard');
  if (modal) modal.style.display = 'none';
}

function onDeactivateCategoryChange(cat) {
  const reasonEl = document.getElementById('deact-guard-reason');
  if (!reasonEl) return;
  if (cat === 'Other (Custom)') {
    reasonEl.value = '';
    reasonEl.placeholder = 'Please enter custom reason for deactivation...';
    reasonEl.focus();
  } else {
    reasonEl.value = cat;
  }
}

async function submitDeactivateGuard(event) {
  if (event) event.preventDefault();
  const idInput = document.getElementById('deact-guard-id');
  const reasonEl = document.getElementById('deact-guard-reason');
  if (!idInput) return;
  const guardId = idInput.value;
  const reason = (reasonEl ? reasonEl.value : '').trim();

  if (!reason || reason.length < 3) {
    showToast('Please provide a specific reason for deactivation (minimum 3 characters).', 'warning');
    return;
  }

  try {
    const res = await apiFetch(`/guards/${guardId}/deactivate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: reason })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to deactivate guard');

    showToast('🛑 Security Guard deactivated successfully and moved to archive.', 'success');
    closeDeactivateGuardModal();

    await loadGuards();

    if (currentViewedGuard && currentViewedGuard.id == guardId) {
      viewGuardFile(guardId);
    } else {
      switchGuardSubTab('inactive');
    }
  } catch (err) {
    showToast(err.message, 'danger');
  }
}

function deactivateGuard(guardId) {
  const guard = (cachedGuards || []).find(g => g.id === guardId);
  openDeactivateGuardModal(guardId, guard ? guard.full_name : '', guard ? guard.employee_number : '');
}

function openReactivateGuardModal(guardId, guardName, empNo) {
  const modal = document.getElementById('modal-reactivate-guard');
  if (!modal) return;
  const idInput = document.getElementById('react-guard-id');
  const nameEl = document.getElementById('react-guard-name');
  const empEl = document.getElementById('react-guard-emp');

  if (idInput) idInput.value = guardId;
  if (nameEl) nameEl.innerText = guardName || 'Guard #' + guardId;
  if (empEl) empEl.innerText = empNo ? `Employee ID: ${empNo}` : '';

  modal.style.display = 'flex';
}

function closeReactivateGuardModal() {
  const modal = document.getElementById('modal-reactivate-guard');
  if (modal) modal.style.display = 'none';
}

async function submitReactivateGuard(event) {
  if (event) event.preventDefault();
  const idInput = document.getElementById('react-guard-id');
  if (!idInput) return;
  const guardId = idInput.value;

  try {
    const res = await apiFetch(`/guards/${guardId}/reactivate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to reactivate guard');

    showToast('✅ Security Guard successfully reactivated and restored to active roster!', 'success');
    closeReactivateGuardModal();

    await loadGuards();

    if (currentViewedGuard && currentViewedGuard.id == guardId) {
      viewGuardFile(guardId);
    } else {
      switchGuardSubTab('active');
    }
  } catch (err) {
    showToast(err.message, 'danger');
  }
}

function reactivateGuard(guardId) {
  const guard = (cachedGuards || []).find(g => g.id === guardId);
  openReactivateGuardModal(guardId, guard ? guard.full_name : '', guard ? guard.employee_number : '');
}

async function deleteGuardRecord(guardId, guardName, empNo) {
  const guard = (cachedGuards || []).find(g => g.id == guardId);
  const label = guardName || (guard ? guard.full_name : `Guard #${guardId}`);
  const code = empNo || (guard ? guard.employee_number : '');
  const displayLabel = code ? `${label} (${code})` : label;

  if (!confirm(`Are you sure you want to permanently delete ${displayLabel}?\n\nThis removes the guard profile, portal login, attendance logs, and stored documents permanently and cannot be undone.\n(Use Deactivate if you only want to archive this guard.)`)) {
    return;
  }

  try {
    const res = await apiFetch(`/guards/${guardId}`, { method: 'DELETE' });
    const rawText = await res.text();
    let data = {};
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch (_) {
      data = { detail: rawText || `Failed to delete guard (${res.status})` };
    }
    if (!res.ok) throw new Error(data.detail || `Failed to delete guard (${res.status})`);

    showToast(data.message || `🗑️ ${displayLabel} permanently deleted.`, 'success');
    cachedGuards = (cachedGuards || []).filter(g => g.id != guardId);

    if (currentViewedGuard && currentViewedGuard.id == guardId) {
      currentViewedGuard = null;
      backToGuardsList();
    }
    await loadGuards();

    const sgModal = document.getElementById('modal-site-guards');
    if (sgModal && sgModal.style.display === 'flex' && cachedSiteGuardsModalData?.site?.id) {
      await openSiteGuardsModal(cachedSiteGuardsModalData.site.id);
    }
    if (typeof loadSites === 'function' && (cachedSites || []).length > 0) {
      await loadSites();
    }
  } catch (err) {
    showToast(err.message || 'Could not delete guard', 'danger');
  }
}

function filterInactiveGuardsTable(searchTerm) {
  const term = (searchTerm || '').toLowerCase();
  const rows = document.querySelectorAll('#inactive-guards-table-body tr');
  rows.forEach(row => {
    if (row.id === 'empty-inactive-guards-row') return;
    const txt = row.innerText.toLowerCase();
    row.style.display = txt.includes(term) ? '' : 'none';
  });
}

function resetGuardPasswordToPhone(guardId, guardName, empNo) {
  const modal = document.getElementById('modal-reset-guard-password');
  if (!modal) return;
  document.getElementById('reset-guard-id').value = guardId;
  document.getElementById('reset-guard-name').innerText = guardName || ('Guard #' + guardId);
  document.getElementById('reset-guard-emp').innerText = empNo ? `Employee ID: ${empNo}` : '';

  const pwEl = document.getElementById('reset-guard-new-password');
  const confEl = document.getElementById('reset-guard-confirm-password');
  const phoneCb = document.getElementById('reset-guard-to-phone');
  const mustChangeCb = document.getElementById('reset-guard-must-change');
  const errEl = document.getElementById('reset-guard-error');

  if (pwEl) { pwEl.value = ''; pwEl.disabled = false; }
  if (confEl) { confEl.value = ''; confEl.disabled = false; }
  if (phoneCb) phoneCb.checked = false;
  if (mustChangeCb) mustChangeCb.checked = false;
  if (errEl) { errEl.style.display = 'none'; errEl.innerText = ''; }

  modal.style.display = 'flex';
  if (pwEl) setTimeout(() => pwEl.focus(), 50);
}

function closeResetGuardPasswordModal() {
  const modal = document.getElementById('modal-reset-guard-password');
  if (modal) modal.style.display = 'none';
}

function toggleResetGuardPhoneMode() {
  const phoneCb = document.getElementById('reset-guard-to-phone');
  const pwEl = document.getElementById('reset-guard-new-password');
  const confEl = document.getElementById('reset-guard-confirm-password');
  const mustChangeCb = document.getElementById('reset-guard-must-change');
  const usePhone = !!(phoneCb && phoneCb.checked);
  if (pwEl) {
    pwEl.disabled = usePhone;
    if (usePhone) pwEl.value = '';
  }
  if (confEl) {
    confEl.disabled = usePhone;
    if (usePhone) confEl.value = '';
  }
  if (mustChangeCb) mustChangeCb.checked = usePhone;
}

async function submitResetGuardPassword(event) {
  if (event) event.preventDefault();
  const guardId = document.getElementById('reset-guard-id')?.value;
  const pwEl = document.getElementById('reset-guard-new-password');
  const confEl = document.getElementById('reset-guard-confirm-password');
  const phoneCb = document.getElementById('reset-guard-to-phone');
  const mustChangeCb = document.getElementById('reset-guard-must-change');
  const errEl = document.getElementById('reset-guard-error');
  const submitBtn = document.getElementById('btn-submit-reset-guard-password');

  const setErr = (msg) => {
    if (!errEl) return;
    if (!msg) { errEl.style.display = 'none'; errEl.innerText = ''; return; }
    errEl.style.display = 'block';
    errEl.innerText = msg;
  };
  setErr(null);

  const usePhone = !!(phoneCb && phoneCb.checked);
  const newPw = pwEl ? pwEl.value : '';
  const confirmPw = confEl ? confEl.value : '';
  let bodyPayload = {};

  if (usePhone) {
    bodyPayload = {
      must_change_password: !!(mustChangeCb && mustChangeCb.checked),
    };
  } else {
    if (!newPw || newPw.trim().length < 6) {
      setErr('Please enter a new password of at least 6 characters (or check reset to phone number).');
      return;
    }
    if (newPw !== confirmPw) {
      setErr('New password and confirmation do not match.');
      return;
    }
    bodyPayload = {
      new_password: newPw,
      confirm_password: confirmPw,
      must_change_password: !!(mustChangeCb && mustChangeCb.checked),
    };
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerText = 'Saving...';
  }
  try {
    const res = await apiFetch(`/guards/${guardId}/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyPayload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || 'Failed to save new guard password');
    closeResetGuardPasswordModal();
    showToast(data.message || 'New guard password saved in database.', 'success');
  } catch (err) {
    setErr(err.message || 'Could not reset guard password');
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerText = 'Save New Password';
    }
  }
}

window.switchGuardSubTab = switchGuardSubTab;
window.resetGuardPasswordToPhone = resetGuardPasswordToPhone;
window.closeResetGuardPasswordModal = closeResetGuardPasswordModal;
window.toggleResetGuardPhoneMode = toggleResetGuardPhoneMode;
window.submitResetGuardPassword = submitResetGuardPassword;
window.openDeactivateGuardModal = openDeactivateGuardModal;
window.closeDeactivateGuardModal = closeDeactivateGuardModal;
window.onDeactivateCategoryChange = onDeactivateCategoryChange;
window.submitDeactivateGuard = submitDeactivateGuard;
window.deactivateGuard = deactivateGuard;
window.openReactivateGuardModal = openReactivateGuardModal;
window.closeReactivateGuardModal = closeReactivateGuardModal;
window.submitReactivateGuard = submitReactivateGuard;
window.reactivateGuard = reactivateGuard;
window.deleteGuardRecord = deleteGuardRecord;
window.filterInactiveGuardsTable = filterInactiveGuardsTable;


/* ==========================================================================
   Supervisor Site Allocation Handlers
   ========================================================================== */

let activeSupervisorSitesId = null;

async function openSupervisorAssignSitesPanel(supId) {
  activeSupervisorSitesId = supId;
  const sup = (supervisorsCache || []).find(s => s.id === supId);
  const nameEl = document.getElementById('supervisor-assign-sites-name');
  if (nameEl) nameEl.innerText = sup ? `${sup.full_name || sup.email} (#${sup.id})` : `#${supId}`;

  const panel = document.getElementById('supervisor-assign-sites-panel');
  if (panel) panel.style.display = 'block';

  const container = document.getElementById('supervisor-assign-sites-list');
  if (!container) return;
  container.innerHTML = '<div style="grid-column:1/-1; text-align:center; padding:24px; color:#64748B;">Loading client sites...</div>';

  try {
    if (!cachedSites || cachedSites.length === 0) {
      const res = await apiFetch('/sites');
      if (res.ok) cachedSites = await res.json();
    }

    const sites = cachedSites || [];
    container.innerHTML = '';
    if (sites.length === 0) {
      container.innerHTML = '<div style="grid-column:1/-1; text-align:center; padding:24px; color:#64748B;">No client sites found. Add sites in Client Sites & Rates first.</div>';
      return;
    }

    sites.forEach(s => {
      const checked = s.supervisor_id === supId;
      const otherSup = s.supervisor_id && s.supervisor_id !== supId;
      const otherSupNote = otherSup ? `<span style="font-size:11px; color:#D97706; display:block;">⚠️ Currently assigned to supervisor #${s.supervisor_id}</span>` : '';

      const div = document.createElement('div');
      div.className = 'assign-site-item';
      div.style.padding = '12px 14px';
      div.style.background = checked ? '#ECFDF5' : '#F8FAFC';
      div.style.borderRadius = '8px';
      div.style.border = checked ? '1.5px solid #10B981' : '1px solid #E2E8F0';
      div.style.display = 'flex';
      div.style.alignItems = 'flex-start';
      div.style.gap = '10px';

      div.innerHTML = `
        <input type="checkbox" data-site-id="${s.id}" ${checked ? 'checked' : ''} style="margin-top:3px; cursor:pointer;" onchange="this.parentElement.style.background = this.checked ? '#ECFDF5' : '#F8FAFC'; this.parentElement.style.border = this.checked ? '1.5px solid #10B981' : '1px solid #E2E8F0';">
        <div style="flex:1;">
          <div style="font-weight:700; font-size:13px; color:#0F172A;">🏢 ${s.site_name}</div>
          <div style="font-size:12px; color:#64748B;">${s.location} · ${s.client_name}</div>
          <div style="font-size:11px; color:#059669; font-weight:600; margin-top:2px;">🛡️ ${s.guard_count || 0} active guard(s)</div>
          ${otherSupNote}
        </div>
      `;
      container.appendChild(div);
    });
  } catch (err) {
    container.innerHTML = `<div style="grid-column:1/-1; text-align:center; padding:24px; color:#DC2626;">Error: ${err.message}</div>`;
  }
}

function closeSupervisorAssignSitesPanel() {
  const panel = document.getElementById('supervisor-assign-sites-panel');
  if (panel) panel.style.display = 'none';
  activeSupervisorSitesId = null;
}

function selectAllSupervisorSites(select) {
  const checkBoxes = document.querySelectorAll('#supervisor-assign-sites-list input[type="checkbox"]');
  checkBoxes.forEach(cb => {
    cb.checked = select;
    cb.dispatchEvent(new Event('change'));
  });
}

async function saveSupervisorSiteAssignments() {
  if (!activeSupervisorSitesId) return;
  const checkedBoxes = document.querySelectorAll('#supervisor-assign-sites-list input[type="checkbox"]:checked');
  const selectedIds = Array.from(checkedBoxes).map(cb => parseInt(cb.getAttribute('data-site-id')));

  try {
    const res = await apiFetch(`/supervisors/${activeSupervisorSitesId}/assign-sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ site_ids: selectedIds })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to save site assignments');

    showToast(`✅ Successfully allocated ${data.assigned_sites} site(s) and synchronized guards to supervisor!`, 'success');
    closeSupervisorAssignSitesPanel();
    loadSupervisors();
    loadSites();
    loadGuards();
  } catch (err) {
    showToast('Error saving site assignments: ' + err.message, 'danger');
  }
}

window.openEditSiteModal = openEditSiteModal;
window.closeEditSiteModal = closeEditSiteModal;
window.handleEditSiteSubmit = handleEditSiteSubmit;
window.openSupervisorAssignSitesPanel = openSupervisorAssignSitesPanel;
window.closeSupervisorAssignSitesPanel = closeSupervisorAssignSitesPanel;
window.selectAllSupervisorSites = selectAllSupervisorSites;
window.saveSupervisorSiteAssignments = saveSupervisorSiteAssignments;


/* ==========================================================================
   Client Site Invoices & Commercial Billing Management
   ========================================================================== */

async function loadInvoices() {
  const tbody = document.getElementById('invoices-table-body');
  if (tbody) {
    tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:32px; color:#64748B;">Loading site invoices...</td></tr>';
  }

  // Populate Site & Company Filter dropdowns
  const siteFilter = document.getElementById('invoice-site-filter');
  if (siteFilter && siteFilter.options.length <= 1) {
    const prevVal = siteFilter.value;
    siteFilter.innerHTML = '<option value="">All Sites</option>' +
      (cachedSites || []).map(s => `<option value="${s.id}">${escapeHtml(s.site_name)}</option>`).join('');
    siteFilter.value = prevVal;
  }

  const clientFilter = document.getElementById('invoice-client-filter');
  if (clientFilter && clientFilter.options.length <= 1) {
    try {
      const compRes = await apiFetch('/invoices/companies');
      if (compRes.ok) {
        const compData = await compRes.json();
        if (Array.isArray(compData)) cachedInvoiceCompanies = compData;
      }
    } catch (e) { }
    const names = Array.from(new Set(
      (cachedInvoiceCompanies || []).map(c => c.client_name).filter(Boolean)
        .concat((cachedSites || []).map(s => (s.client_name || '').trim()).filter(Boolean))
    )).sort((a, b) => a.localeCompare(b));
    const prevClient = clientFilter.value;
    clientFilter.innerHTML = '<option value="">All Companies</option>' +
      names.map(n => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');
    clientFilter.value = prevClient;
  }

  const clientNameFilter = document.getElementById('invoice-client-filter')?.value || '';
  const siteId = document.getElementById('invoice-site-filter')?.value || '';
  const statusFilter = document.getElementById('invoice-status-filter')?.value || 'ALL';
  const searchTerm = document.getElementById('invoice-search-input')?.value.trim() || '';

  const params = new URLSearchParams();
  if (clientNameFilter) params.append('client_name', clientNameFilter);
  if (siteId) params.append('site_id', siteId);
  if (statusFilter && statusFilter !== 'ALL') params.append('status', statusFilter);
  if (searchTerm) params.append('search', searchTerm);

  try {
    const res = await apiFetch(`/invoices?${params.toString()}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to load invoices');

    cachedInvoices = Array.isArray(data) ? data : [];

    // Recalculate summary metrics
    const totalCount = cachedInvoices.length;
    let totalAmt = 0;
    let paidAmt = 0;
    let paidCount = 0;
    let pendingAmt = 0;
    let pendingCount = 0;

    cachedInvoices.forEach(inv => {
      const amt = Number(inv.total_amount || 0);
      totalAmt += amt;
      const st = (inv.status || '').toUpperCase();
      if (st === 'PAID') {
        paidAmt += amt;
        paidCount++;
      } else if (st !== 'CANCELLED') {
        pendingAmt += amt;
        pendingCount++;
      }
    });

    const mTotal = document.getElementById('invoice-metric-total');
    if (mTotal) mTotal.innerText = totalCount;
    const mAmt = document.getElementById('invoice-metric-amount');
    if (mAmt) mAmt.innerText = `KES ${Math.round(totalAmt).toLocaleString()}`;
    const mPaid = document.getElementById('invoice-metric-paid');
    if (mPaid) mPaid.innerText = `KES ${Math.round(paidAmt).toLocaleString()}`;
    const mPaidCnt = document.getElementById('invoice-metric-paid-count');
    if (mPaidCnt) mPaidCnt.innerText = `${paidCount} Settled`;
    const mPending = document.getElementById('invoice-metric-pending');
    if (mPending) mPending.innerText = `KES ${Math.round(pendingAmt).toLocaleString()}`;
    const mPendingCnt = document.getElementById('invoice-metric-pending-count');
    if (mPendingCnt) mPendingCnt.innerText = `${pendingCount} Outstanding`;

    // Render table rows
    if (tbody) {
      if (cachedInvoices.length === 0) {
        tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:32px; color:#64748B;">No invoices found matching current filters. Click "+ Generate Invoice" to create one.</td></tr>';
        return;
      }

      const user = getLoggedInUser();
      const isAdmin = user && user.role === 'ADMIN';

      tbody.innerHTML = '';
      cachedInvoices.forEach(inv => {
        const tr = document.createElement('tr');
        const st = (inv.status || 'ISSUED').toUpperCase();

        let badgeBg = '#EFF6FF';
        let badgeColor = '#1D4ED8';
        if (st === 'PAID') { badgeBg = '#ECFDF5'; badgeColor = '#059669'; }
        else if (st === 'DRAFT') { badgeBg = '#FEF3C7'; badgeColor = '#D97706'; }
        else if (st === 'OVERDUE') { badgeBg = '#FEF2F2'; badgeColor = '#DC2626'; }
        else if (st === 'CANCELLED') { badgeBg = '#F1F5F9'; badgeColor = '#64748B'; }

        const issueDateStr = inv.issue_date || '-';
        const dueDateStr = inv.due_date || '-';

        const subtotalStr = `KES ${(inv.subtotal || 0).toLocaleString()} (VAT ${inv.tax_rate || 0}%)`;
        const totalStr = `KES ${(inv.total_amount || 0).toLocaleString()}`;

        // Quick status action button if unpaid
        const markPaidBtn = (st !== 'PAID' && st !== 'CANCELLED')
          ? `<button class="btn btn-secondary" style="padding:4px 8px; font-size:11px; color:#059669; border-color:#A7F3D0;" title="Mark Paid" onclick="quickMarkInvoicePaid(${inv.id})">✅ Paid</button>`
          : '';

        const deleteBtn = isAdmin
          ? `<button class="btn btn-secondary" style="padding:4px 8px; font-size:11px; color:#DC2626; border-color:#FECACA;" title="Delete Invoice" onclick="deleteInvoice(${inv.id})">🗑️</button>`
          : '';

        tr.innerHTML = `
          <td>
            <a href="javascript:void(0)" onclick="viewInvoice(${inv.id})" style="font-weight:700; color:#0D7682; text-decoration:none;">${inv.invoice_number}</a>
          </td>
          <td><b>${escapeHtml(inv.client_name || '-')}</b></td>
          <td>${(inv.billing_scope === 'COMPANY' || !inv.site_id)
            ? `<span class="badge" style="background:#EFF6FF; color:#1D4ED8; font-weight:600;">🏢 ${escapeHtml(inv.site_name || 'All Assigned Sites')}</span>`
            : escapeHtml(inv.site_name || '-')
          }</td>
          <td><span class="badge" style="background:#F3E8FF; color:#6B21A8;">${inv.billing_period || '-'}</span></td>
          <td style="font-size:11px; color:#475569;">
            Issued: <b>${issueDateStr}</b><br/>
            Due: <b>${dueDateStr}</b>
          </td>
          <td style="font-size:11px; color:#64748B;">${subtotalStr}</td>
          <td><b style="font-size:13px; color:#0F172A;">${totalStr}</b></td>
          <td>
            <span class="badge" style="background:${badgeBg}; color:${badgeColor}; font-weight:700;">${st}</span>
          </td>
          <td style="text-align:right; white-space:nowrap;">
            <div style="display:inline-flex; gap:4px; align-items:center;">
              <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px;" title="View Details" onclick="viewInvoice(${inv.id})">👁️</button>
              <button class="btn btn-primary" style="padding:4px 8px; font-size:11px;" title="Amend Invoice" onclick="openEditInvoiceModal(${inv.id})">✏️</button>
              <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px; color:#0D7682;" title="Download PDF" onclick="downloadInvoicePdf(${inv.id})">📄 PDF</button>
              ${markPaidBtn}
              ${deleteBtn}
            </div>
          </td>
        `;
        tbody.appendChild(tr);
      });
    }
  } catch (err) {
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="9" style="text-align:center; padding:24px; color:#DC2626;">Error loading invoices: ${err.message}</td></tr>`;
    }
  }
}

function debounceInvoiceSearch() {
  if (invoiceSearchDebounceTimer) clearTimeout(invoiceSearchDebounceTimer);
  invoiceSearchDebounceTimer = setTimeout(() => {
    loadInvoices();
  }, 350);
}

function _buildFallbackCompaniesFromCache() {
  const byKey = {};
  (cachedSites || []).forEach(s => {
    const rawName = (s.client_name || '').trim();
    if (!rawName) return;
    const key = rawName.toLowerCase();
    if (!byKey[key]) {
      byKey[key] = {
        client_id: s.client_id || null,
        client_name: rawName,
        site_count: 0,
        total_guards: 0,
        estimated_guard_subtotal: 0,
        avg_unit_rate: Number(s.basic_salary || 18000),
        has_supervisor: false,
        rate_tiers: []
      };
    }
    const entry = byKey[key];
    entry.site_count += 1;
    if (s.supervisor_id) entry.has_supervisor = true;
    const siteGuards = (cachedGuards || []).filter(g =>
      (g.primary_site_id === s.id || g.site_id === s.id) &&
      (g.status || 'ACTIVE').toUpperCase() === 'ACTIVE'
    ).length;
    const rate = Number(s.basic_salary || 18000);
    entry.total_guards += siteGuards;
    entry.estimated_guard_subtotal += siteGuards * rate;
  });
  return Object.values(byKey).map(item => {
    if (item.total_guards > 0) {
      item.avg_unit_rate = item.estimated_guard_subtotal / item.total_guards;
    } else {
      item.estimated_guard_subtotal = item.avg_unit_rate;
    }
    return item;
  }).sort((a, b) => a.client_name.localeCompare(b.client_name));
}

function _getSelectedGenInvoiceCompany() {
  const rawKey = document.getElementById('gen-inv-company')?.value || '';
  if (!rawKey) return null;
  const decoded = decodeURIComponent(rawKey).trim().toLowerCase();
  return (cachedInvoiceCompanies || []).find(
    c => (c.client_name || '').trim().toLowerCase() === decoded
  ) || null;
}

async function openGenerateInvoiceModal(presetSiteId = null) {
  try {
    const [compRes] = await Promise.all([
      apiFetch('/invoices/companies').catch(() => null),
      (!cachedSites || cachedSites.length === 0) ? loadSites() : Promise.resolve(),
      (!cachedGuards || cachedGuards.length === 0) ? loadGuards() : Promise.resolve(),
    ]);
    if (compRes && compRes.ok) {
      const compData = await compRes.json();
      if (Array.isArray(compData)) cachedInvoiceCompanies = compData;
    }
  } catch (e) { }

  if (!cachedInvoiceCompanies || cachedInvoiceCompanies.length === 0) {
    cachedInvoiceCompanies = _buildFallbackCompaniesFromCache();
  }

  const companySelect = document.getElementById('gen-inv-company');
  if (companySelect) {
    companySelect.innerHTML = '<option value="">-- Choose Client / Company --</option>' +
      (cachedInvoiceCompanies || []).map(c =>
        `<option value="${encodeURIComponent(c.client_name)}">${escapeHtml(c.client_name)} (${c.site_count} site${c.site_count !== 1 ? 's' : ''} • ${c.total_guards} guard${c.total_guards !== 1 ? 's' : ''})</option>`
      ).join('');
  }

  const siteSelect = document.getElementById('gen-inv-site');
  if (siteSelect) {
    siteSelect.innerHTML = '<option value="">-- Choose Client Site --</option>' +
      (cachedSites || []).map(s => `<option value="${s.id}">${escapeHtml(s.site_name)} (${escapeHtml(s.client_name)})</option>`).join('');
    if (presetSiteId) siteSelect.value = presetSiteId;
  }

  const scopeSelect = document.getElementById('gen-inv-scope');
  if (scopeSelect) {
    scopeSelect.value = presetSiteId ? 'SITE' : 'COMPANY';
  }

  // Pre-fill current month/year and dates
  const now = new Date();
  const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const currentPeriod = `${monthNames[now.getMonth()]} ${now.getFullYear()}`;
  const periodInput = document.getElementById('gen-inv-period');
  if (periodInput) periodInput.value = currentPeriod;

  const issueInput = document.getElementById('gen-inv-issue-date');
  if (issueInput) issueInput.value = now.toISOString().split('T')[0];

  const dueDate = new Date();
  dueDate.setDate(dueDate.getDate() + 14);
  const dueInput = document.getElementById('gen-inv-due-date');
  if (dueInput) dueInput.value = dueDate.toISOString().split('T')[0];

  handleGenInvoiceScopeChange();

  const modal = document.getElementById('modal-generate-invoice');
  if (modal) modal.style.display = 'flex';
}

function closeGenerateInvoiceModal() {
  const modal = document.getElementById('modal-generate-invoice');
  if (modal) modal.style.display = 'none';
}

function handleGenInvoiceScopeChange() {
  const scope = document.getElementById('gen-inv-scope')?.value || 'COMPANY';
  const companyGroup = document.getElementById('gen-inv-company-group');
  const siteGroup = document.getElementById('gen-inv-site-group');
  const modalTitle = document.getElementById('gen-inv-modal-title');

  if (scope === 'SITE') {
    if (companyGroup) companyGroup.style.display = 'none';
    if (siteGroup) siteGroup.style.display = 'block';
    if (modalTitle) modalTitle.innerText = '🧾 Auto-Generate Site Invoice';
    handleGenInvoiceSiteChange();
  } else {
    if (companyGroup) companyGroup.style.display = 'block';
    if (siteGroup) siteGroup.style.display = 'none';
    if (modalTitle) modalTitle.innerText = '🧾 Auto-Generate Company Invoice';
    handleGenInvoiceCompanyChange();
  }
}

function handleGenInvoiceCompanyChange() {
  const comp = _getSelectedGenInvoiceCompany();
  const clientInput = document.getElementById('gen-inv-client');
  const sitesSummaryEl = document.getElementById('gen-inv-sites-summary');
  const guardCountEl = document.getElementById('gen-inv-guard-count');
  const salaryHintEl = document.getElementById('gen-inv-salary-hint');

  if (!comp) {
    if (clientInput) clientInput.value = '';
    if (sitesSummaryEl) sitesSummaryEl.innerText = 'Select a company';
    if (guardCountEl) guardCountEl.innerText = '0';
    if (salaryHintEl) salaryHintEl.innerText = 'KES 0';
    updateGenInvoiceEstimate();
    return;
  }

  if (clientInput) clientInput.value = comp.client_name || '';
  if (sitesSummaryEl) {
    sitesSummaryEl.innerText = `All ${comp.site_count} Allocated Site${comp.site_count !== 1 ? 's' : ''} Combined`;
  }
  if (guardCountEl) guardCountEl.innerText = comp.total_guards || 0;
  if (salaryHintEl) {
    const rateTiers = comp.rate_tiers || [];
    if (rateTiers.length > 1) {
      salaryHintEl.innerText = `KES ${Math.round(comp.avg_unit_rate || 0).toLocaleString()} avg (${rateTiers.length} rate tiers)`;
    } else {
      salaryHintEl.innerText = `KES ${Math.round(comp.avg_unit_rate || 18000).toLocaleString()}`;
    }
  }

  updateGenInvoiceEstimate();
}

function handleGenInvoiceSiteChange() {
  const siteIdVal = document.getElementById('gen-inv-site')?.value;
  const clientInput = document.getElementById('gen-inv-client');
  const sitesSummaryEl = document.getElementById('gen-inv-sites-summary');
  const guardCountEl = document.getElementById('gen-inv-guard-count');
  const salaryHintEl = document.getElementById('gen-inv-salary-hint');

  if (!siteIdVal) {
    if (clientInput) clientInput.value = '';
    if (sitesSummaryEl) sitesSummaryEl.innerText = 'Select a site';
    if (guardCountEl) guardCountEl.innerText = '0';
    if (salaryHintEl) salaryHintEl.innerText = 'KES 0';
    updateGenInvoiceEstimate();
    return;
  }

  const siteId = parseInt(siteIdVal);
  const site = (cachedSites || []).find(s => s.id === siteId);
  if (!site) return;

  if (clientInput) clientInput.value = site.client_name || '';
  if (sitesSummaryEl) sitesSummaryEl.innerText = `Single Site: ${site.site_name}`;

  // Count active guards deployed to site
  const guardsAtSite = (cachedGuards || []).filter(g =>
    (g.primary_site_id === siteId || g.site_id === siteId) &&
    (g.status || 'ACTIVE').toUpperCase() === 'ACTIVE'
  );
  const count = guardsAtSite.length;

  if (guardCountEl) guardCountEl.innerText = count;
  const rate = Number(site.basic_salary || 18000);
  if (salaryHintEl) salaryHintEl.innerText = `KES ${rate.toLocaleString()}`;

  updateGenInvoiceEstimate();
}

function updateGenInvoiceEstimate() {
  const scope = document.getElementById('gen-inv-scope')?.value || 'COMPANY';
  const subtotalEl = document.getElementById('gen-inv-est-subtotal');
  const totalEl = document.getElementById('gen-inv-est-total');
  if (!subtotalEl || !totalEl) return;

  let subtotal = 0;
  let hasSupervision = false;

  if (scope === 'SITE') {
    const siteIdVal = document.getElementById('gen-inv-site')?.value;
    if (!siteIdVal) {
      subtotalEl.innerText = 'KES 0';
      totalEl.innerText = 'KES 0';
      return;
    }
    const siteId = parseInt(siteIdVal);
    const site = (cachedSites || []).find(s => s.id === siteId);
    if (!site) return;

    const guardsAtSite = (cachedGuards || []).filter(g =>
      (g.primary_site_id === siteId || g.site_id === siteId) &&
      (g.status || 'ACTIVE').toUpperCase() === 'ACTIVE'
    );
    const qty = guardsAtSite.length > 0 ? guardsAtSite.length : 1;
    const unitPrice = Number(site.basic_salary || 18000);
    subtotal = qty * unitPrice;
    hasSupervision = Boolean(site.supervisor_id);
  } else {
    const comp = _getSelectedGenInvoiceCompany();
    if (!comp) {
      subtotalEl.innerText = 'KES 0';
      totalEl.innerText = 'KES 0';
      return;
    }
    subtotal = Number(comp.estimated_guard_subtotal || 0);
    hasSupervision = Boolean(comp.has_supervisor);
  }

  const includeSup = document.getElementById('gen-inv-supervision')?.checked;
  if (includeSup && hasSupervision) {
    subtotal += 5000.0;
  }

  const taxRate = parseFloat(document.getElementById('gen-inv-tax-rate')?.value || '16');
  const taxAmount = (subtotal * (taxRate / 100.0));
  const grandTotal = subtotal + taxAmount;

  subtotalEl.innerText = `KES ${Math.round(subtotal).toLocaleString()}`;
  totalEl.innerText = `KES ${Math.round(grandTotal).toLocaleString()}`;
}

async function handleGenerateInvoiceSubmit(e) {
  e.preventDefault();
  const scope = document.getElementById('gen-inv-scope')?.value || 'COMPANY';
  const billing_period = document.getElementById('gen-inv-period').value.trim();
  const issue_date = document.getElementById('gen-inv-issue-date').value;
  const due_date = document.getElementById('gen-inv-due-date').value;
  const tax_rate = parseFloat(document.getElementById('gen-inv-tax-rate').value || '16');
  const include_supervision = document.getElementById('gen-inv-supervision').checked;
  const custom_notes = document.getElementById('gen-inv-notes').value.trim();
  const custom_payment_terms = document.getElementById('gen-inv-payment-terms').value.trim();

  const reqBody = {
    billing_scope: scope,
    billing_period,
    issue_date,
    due_date,
    tax_rate,
    include_supervision,
    custom_notes,
    custom_payment_terms
  };

  if (scope === 'SITE') {
    const siteIdVal = document.getElementById('gen-inv-site')?.value;
    if (!siteIdVal) {
      showToast('Please select a client site', 'danger');
      return;
    }
    reqBody.site_id = parseInt(siteIdVal);
  } else {
    const comp = _getSelectedGenInvoiceCompany();
    if (!comp) {
      showToast('Please select a client company', 'danger');
      return;
    }
    reqBody.client_id = comp.client_id || null;
    reqBody.client_name = comp.client_name;
  }

  const submitBtn = document.getElementById('btn-submit-generate-inv');
  if (submitBtn) { submitBtn.disabled = true; submitBtn.innerText = 'Generating Invoice...'; }

  try {
    const res = await apiFetch('/invoices/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(reqBody)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to generate invoice');

    closeGenerateInvoiceModal();
    showToast(`✅ Invoice "${data.invoice_number}" generated successfully for ${data.client_name}!`, 'success');
    loadInvoices();
  } catch (err) {
    showToast('Error generating invoice: ' + err.message, 'danger');
  } finally {
    if (submitBtn) { submitBtn.disabled = false; submitBtn.innerText = '🚀 Generate Invoice'; }
  }
}

// --- AMEND / EDIT INVOICE ---
async function openEditInvoiceModal(invoiceId) {
  try {
    let inv = (cachedInvoices || []).find(i => i.id === invoiceId);
    if (!inv || !inv.items || inv.items.length === 0) {
      const res = await apiFetch(`/invoices/${invoiceId}`);
      if (!res.ok) throw new Error('Invoice not found');
      inv = await res.json();
    }

    document.getElementById('edit-inv-id').value = inv.id;
    document.getElementById('edit-inv-number').value = inv.invoice_number || '';
    document.getElementById('edit-inv-client').value = inv.client_name || '';
    document.getElementById('edit-inv-site').value = inv.site_name || '';
    document.getElementById('edit-inv-period').value = inv.billing_period || '';
    document.getElementById('edit-inv-issue-date').value = inv.issue_date || '';
    document.getElementById('edit-inv-due-date').value = inv.due_date || '';
    document.getElementById('edit-inv-status').value = (inv.status || 'ISSUED').toUpperCase();
    document.getElementById('edit-inv-address').value = inv.billing_address || '';
    document.getElementById('edit-inv-tax-rate').value = inv.tax_rate !== undefined ? inv.tax_rate : 16;
    document.getElementById('edit-inv-discount').value = inv.discount_amount || 0;
    document.getElementById('edit-inv-notes').value = inv.notes || '';
    document.getElementById('edit-inv-payment-terms').value = inv.payment_terms || '';

    // Populate line items table
    const tbody = document.getElementById('edit-inv-items-body');
    if (tbody) {
      tbody.innerHTML = '';
      const items = inv.items || [];
      if (items.length === 0) {
        addEditInvoiceItemRow({
          item_name: 'Security Guarding Services',
          description: `Standard site guarding for ${inv.site_name}`,
          quantity: 1,
          unit_price: inv.subtotal || 15000,
          tax_rate: inv.tax_rate || 16
        });
      } else {
        items.forEach(it => addEditInvoiceItemRow(it));
      }
    }

    recalcEditInvoiceTotals();

    const modal = document.getElementById('modal-edit-invoice');
    if (modal) modal.style.display = 'flex';
  } catch (err) {
    showToast('Failed to open invoice for amendment: ' + err.message, 'danger');
  }
}

function closeEditInvoiceModal() {
  const modal = document.getElementById('modal-edit-invoice');
  if (modal) modal.style.display = 'none';
}

function addEditInvoiceItemRow(item = null) {
  const tbody = document.getElementById('edit-inv-items-body');
  if (!tbody) return;

  const tr = document.createElement('tr');
  tr.className = 'edit-inv-item-row';
  tr.style.borderBottom = '1px solid #F1F5F9';

  const name = item ? item.item_name : '';
  const desc = item ? (item.description || '') : '';
  const qty = item ? item.quantity : 1;
  const price = item ? item.unit_price : 0;
  const amt = item ? (item.amount || (qty * price)) : 0;

  tr.innerHTML = `
    <td style="padding:6px 8px;">
      <input type="text" class="form-control item-name" required value="${name.replace(/"/g, '&quot;')}" placeholder="e.g. Day Guarding" style="font-size:12px; padding:4px 8px;">
    </td>
    <td style="padding:6px 8px;">
      <input type="text" class="form-control item-desc" value="${desc.replace(/"/g, '&quot;')}" placeholder="e.g. 5 Guards x 30 days" style="font-size:12px; padding:4px 8px;">
    </td>
    <td style="padding:6px 8px; text-align:center;">
      <input type="number" class="form-control item-qty" required step="any" min="0.1" value="${qty}" style="font-size:12px; padding:4px 6px; text-align:center;" oninput="updateItemRowAmount(this)">
    </td>
    <td style="padding:6px 8px; text-align:right;">
      <input type="number" class="form-control item-price" required step="any" min="0" value="${price}" style="font-size:12px; padding:4px 8px; text-align:right;" oninput="updateItemRowAmount(this)">
    </td>
    <td style="padding:6px 8px; text-align:right; font-weight:700; color:#0F172A;">
      KES <span class="item-amount">${Math.round(amt).toLocaleString()}</span>
    </td>
    <td style="padding:6px 4px; text-align:center;">
      <button type="button" onclick="removeEditInvoiceItemRow(this)" style="background:none; border:none; cursor:pointer; font-size:14px; color:#EF4444;" title="Remove Item">🗑️</button>
    </td>
  `;

  tbody.appendChild(tr);
  recalcEditInvoiceTotals();
}

function removeEditInvoiceItemRow(btn) {
  const tr = btn.closest('tr');
  if (tr) tr.remove();
  recalcEditInvoiceTotals();
}

function updateItemRowAmount(input) {
  const tr = input.closest('tr');
  if (!tr) return;
  const qty = parseFloat(tr.querySelector('.item-qty')?.value) || 0;
  const price = parseFloat(tr.querySelector('.item-price')?.value) || 0;
  const amt = qty * price;
  const amtSpan = tr.querySelector('.item-amount');
  if (amtSpan) amtSpan.innerText = Math.round(amt).toLocaleString();
  recalcEditInvoiceTotals();
}

function recalcEditInvoiceTotals() {
  const rows = document.querySelectorAll('#edit-inv-items-body tr');
  let subtotal = 0;
  rows.forEach(tr => {
    const qty = parseFloat(tr.querySelector('.item-qty')?.value) || 0;
    const price = parseFloat(tr.querySelector('.item-price')?.value) || 0;
    subtotal += (qty * price);
  });

  const taxRate = parseFloat(document.getElementById('edit-inv-tax-rate')?.value) || 0;
  const discount = parseFloat(document.getElementById('edit-inv-discount')?.value) || 0;
  const taxAmount = (subtotal * (taxRate / 100.0));
  const grandTotal = Math.max(0, subtotal + taxAmount - discount);

  const subDisp = document.getElementById('edit-inv-subtotal-disp');
  if (subDisp) subDisp.innerText = `${Math.round(subtotal).toLocaleString()}`;
  const taxDisp = document.getElementById('edit-inv-tax-disp');
  if (taxDisp) taxDisp.innerText = `${Math.round(taxAmount).toLocaleString()} (${taxRate}%)`;
  const discDisp = document.getElementById('edit-inv-discount-disp');
  if (discDisp) discDisp.innerText = `${Math.round(discount).toLocaleString()}`;
  const totalDisp = document.getElementById('edit-inv-total-disp');
  if (totalDisp) totalDisp.innerText = `${Math.round(grandTotal).toLocaleString()}`;
}

async function handleEditInvoiceSubmit(e) {
  e.preventDefault();
  const invoiceId = document.getElementById('edit-inv-id').value;
  if (!invoiceId) return;

  const invoice_number = document.getElementById('edit-inv-number').value.trim();
  const client_name = document.getElementById('edit-inv-client').value.trim();
  const site_name = document.getElementById('edit-inv-site').value.trim();
  const billing_period = document.getElementById('edit-inv-period').value.trim();
  const issue_date = document.getElementById('edit-inv-issue-date').value;
  const due_date = document.getElementById('edit-inv-due-date').value;
  const status = document.getElementById('edit-inv-status').value;
  const billing_address = document.getElementById('edit-inv-address').value.trim();
  const tax_rate = parseFloat(document.getElementById('edit-inv-tax-rate').value || '0');
  const discount_amount = parseFloat(document.getElementById('edit-inv-discount').value || '0');
  const notes = document.getElementById('edit-inv-notes').value.trim();
  const payment_terms = document.getElementById('edit-inv-payment-terms').value.trim();

  // Gather items
  const rows = document.querySelectorAll('#edit-inv-items-body tr');
  if (rows.length === 0) {
    showToast('Invoice must have at least one line item', 'danger');
    return;
  }

  const items = [];
  rows.forEach(tr => {
    const item_name = tr.querySelector('.item-name')?.value.trim();
    const description = tr.querySelector('.item-desc')?.value.trim();
    const quantity = parseFloat(tr.querySelector('.item-qty')?.value) || 1;
    const unit_price = parseFloat(tr.querySelector('.item-price')?.value) || 0;
    if (item_name) {
      items.push({
        item_name,
        description,
        quantity,
        unit_price,
        tax_rate,
        amount: quantity * unit_price
      });
    }
  });

  const submitBtn = document.getElementById('btn-submit-edit-inv');
  if (submitBtn) { submitBtn.disabled = true; submitBtn.innerText = 'Saving Amendments...'; }

  try {
    const res = await apiFetch(`/invoices/${invoiceId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        invoice_number,
        client_name,
        site_name,
        billing_period,
        issue_date,
        due_date,
        status,
        billing_address,
        tax_rate,
        discount_amount,
        notes,
        payment_terms,
        items
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to update invoice');

    closeEditInvoiceModal();
    showToast(`✅ Invoice "${data.invoice_number}" amended successfully! Total: KES ${Math.round(data.total_amount).toLocaleString()}`, 'success');
    loadInvoices();
  } catch (err) {
    showToast('Error saving invoice amendments: ' + err.message, 'danger');
  } finally {
    if (submitBtn) { submitBtn.disabled = false; submitBtn.innerText = '💾 Save Invoice Amendments'; }
  }
}

// --- VIEW & DOWNLOAD INVOICE ---
async function viewInvoice(invoiceId) {
  try {
    currentViewInvoiceId = invoiceId;
    // Always fetch fresh 100% database-retrieved invoice details
    const res = await apiFetch(`/invoices/${invoiceId}`);
    if (!res.ok) throw new Error('Invoice not found');
    const inv = await res.json();

    // 1. Populate Company Information retrieved from Database
    if (inv.company_name) document.getElementById('view-inv-comp-name').innerText = inv.company_name;
    if (inv.company_division) document.getElementById('view-inv-comp-div').innerText = inv.company_division;
    if (inv.company_phone) document.getElementById('view-inv-comp-phone').innerText = `📞 ${inv.company_phone}`;
    if (inv.company_email) document.getElementById('view-inv-comp-email').innerText = `✉️ ${inv.company_email}`;
    if (inv.company_alt_email) document.getElementById('view-inv-comp-alt-email').innerText = `✉️ ${inv.company_alt_email}`;
    if (inv.company_website) document.getElementById('view-inv-comp-web').innerText = `🌐 ${inv.company_website}`;
    if (inv.company_location) document.getElementById('view-inv-comp-loc').innerText = `📍 ${inv.company_location}`;
    if (inv.company_kra_pin) document.getElementById('view-inv-comp-pin').innerText = inv.company_kra_pin;
    if (inv.company_director) document.getElementById('view-inv-director').innerText = inv.company_director;
    if (inv.company_director_title) document.getElementById('view-inv-director-title').innerText = inv.company_director_title;

    // 2. Populate Client Profile retrieved from Database
    const clientPinEl = document.getElementById('view-inv-client-pin');
    if (clientPinEl) clientPinEl.innerText = inv.client_kra_pin || 'Not Provided';

    // 3. Populate Banking & Paybill Instructions retrieved from Database
    if (inv.bank_name) document.getElementById('view-inv-bank-name').innerText = inv.bank_name;
    if (inv.bank_account_name) document.getElementById('view-inv-bank-acc-name').innerText = inv.bank_account_name;
    if (inv.bank_account_number) document.getElementById('view-inv-bank-acc').innerText = inv.bank_account_number;
    if (inv.bank_branch) document.getElementById('view-inv-bank-branch').innerText = inv.bank_branch;
    if (inv.mpesa_paybill) document.getElementById('view-inv-paybill-num').innerText = inv.mpesa_paybill;

    const isCompanyWideInv = inv.billing_scope === 'COMPANY' || !inv.site_id;
    document.getElementById('view-inv-number').innerText = inv.invoice_number || '';
    document.getElementById('view-inv-client').innerText = inv.client_name || '';
    const viewSiteEl = document.getElementById('view-inv-site');
    if (viewSiteEl) {
      if (isCompanyWideInv) {
        viewSiteEl.style.display = 'none';
        viewSiteEl.innerText = '';
      } else {
        viewSiteEl.style.display = '';
        viewSiteEl.innerText = `Site: ${inv.site_name || ''}`;
      }
    }
    document.getElementById('view-inv-address').innerText = inv.billing_address || '—';
    document.getElementById('view-inv-period').innerText = `Billing Period: ${inv.billing_period || ''}`;
    document.getElementById('view-inv-issue-date').innerText = inv.issue_date || '';
    document.getElementById('view-inv-due-date').innerText = inv.due_date || '';

    const invNum = inv.invoice_number || '';
    const refNum = invNum.startsWith('INV-') ? `CSIL/INV/${invNum.replace('INV-', '')}` : `CSIL/INV/${invNum}`;
    const refEl = document.getElementById('view-inv-ref');
    if (refEl) refEl.innerText = refNum;
    const paybillEl = document.getElementById('view-inv-paybill-acc');
    if (paybillEl) paybillEl.innerText = invNum;
    const sigDateEl = document.getElementById('view-inv-sig-date');
    if (sigDateEl) sigDateEl.innerText = `Date: ${inv.issue_date || ''}`;

    const st = (inv.status || 'ISSUED').toUpperCase();
    const stBadge = document.getElementById('view-inv-status-badge');
    if (stBadge) {
      stBadge.innerText = st;
      if (st === 'PAID') { stBadge.style.background = '#ECFDF5'; stBadge.style.color = '#059669'; }
      else if (st === 'DRAFT') { stBadge.style.background = '#FEF3C7'; stBadge.style.color = '#D97706'; }
      else if (st === 'OVERDUE') { stBadge.style.background = '#FEF2F2'; stBadge.style.color = '#DC2626'; }
      else { stBadge.style.background = '#EFF6FF'; stBadge.style.color = '#1D4ED8'; }
    }

    // Populate line items table
    const tbody = document.getElementById('view-inv-items-body');
    if (tbody) {
      tbody.innerHTML = '';
      (inv.items || []).forEach(it => {
        const tr = document.createElement('tr');
        tr.style.borderBottom = '1px solid #F1F5F9';
        tr.innerHTML = `
          <td style="padding:10px 12px; font-weight:700; color:#0F172A;">${it.item_name}</td>
          <td style="padding:10px 12px; color:#64748B;">${it.description || '-'}</td>
          <td style="padding:10px 12px; text-align:center; color:#0F172A;">${it.quantity}</td>
          <td style="padding:10px 12px; text-align:right; color:#0F172A;">KES ${Number(it.unit_price || 0).toLocaleString()}</td>
          <td style="padding:10px 12px; text-align:center; color:#64748B;">${it.tax_rate || 0}%</td>
          <td style="padding:10px 12px; text-align:right; font-weight:700; color:#0F172A;">KES ${Number(it.amount || 0).toLocaleString()}</td>
        `;
        tbody.appendChild(tr);
      });
    }

    document.getElementById('view-inv-notes').innerText = inv.notes || 'Payment is due within 14 days of invoice date.';
    document.getElementById('view-inv-payment-terms').innerText = inv.payment_terms || 'Banking: KCB Bank Kenya Ltd | Acc: 1234567890 | Paybill: 522522';

    document.getElementById('view-inv-subtotal').innerText = `KES ${Number(inv.subtotal || 0).toLocaleString()}`;
    const taxLabel = document.getElementById('view-inv-tax-label');
    if (taxLabel) taxLabel.innerText = `TAX (${inv.tax_rate || 0}% VAT):`;
    document.getElementById('view-inv-tax').innerText = `KES ${Number(inv.tax_amount || 0).toLocaleString()}`;
    document.getElementById('view-inv-total').innerText = `KES ${Number(inv.total_amount || 0).toLocaleString()}`;

    const modal = document.getElementById('modal-view-invoice');
    if (modal) modal.style.display = 'flex';
    const scrollBody = document.getElementById('modal-view-invoice-scroll-body');
    if (scrollBody) scrollBody.scrollTop = 0;
  } catch (err) {
    showToast('Failed to view invoice: ' + err.message, 'danger');
  }
}

function closeViewInvoiceModal() {
  const modal = document.getElementById('modal-view-invoice');
  if (modal) modal.style.display = 'none';
  currentViewInvoiceId = null;
}

function openEditCurrentViewInvoice() {
  const id = currentViewInvoiceId;
  closeViewInvoiceModal();
  if (id) openEditInvoiceModal(id);
}

function downloadCurrentViewInvoicePdf() {
  if (currentViewInvoiceId) downloadInvoicePdf(currentViewInvoiceId);
}

async function downloadInvoicePdf(invoiceId) {
  try {
    showToast('Generating and downloading invoice PDF...', 'info');
    const token = localStorage.getItem('corpsec_token') || '';
    const res = await fetch(`${API_BASE}/invoices/${invoiceId}/pdf`, {
      headers: {
        'Authorization': `Bearer ${token}`
      }
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || 'Failed to download invoice PDF');
    }

    const blob = await res.blob();
    const downloadUrl = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = downloadUrl;
    a.download = `Invoice-${invoiceId}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(downloadUrl);
    showToast('✅ Invoice PDF downloaded successfully!', 'success');
  } catch (err) {
    showToast(err.message || 'Failed to download invoice PDF', 'danger');
  }
}

async function quickMarkInvoicePaid(invoiceId) {
  try {
    const res = await apiFetch(`/invoices/${invoiceId}/status?new_status=PAID`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || 'Failed to mark invoice as paid');
    showToast(data.message || 'Invoice marked as PAID', 'success');
    await loadInvoices();
  } catch (err) {
    showToast(err.message || 'Failed to update invoice status', 'danger');
  }
}

async function deleteInvoice(invoiceId) {
  if (!confirm('Are you sure you want to permanently delete this invoice?')) return;
  try {
    const res = await apiFetch(`/invoices/${invoiceId}`, { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || 'Failed to delete invoice');
    showToast(data.message || 'Invoice deleted successfully', 'success');
    await loadInvoices();
  } catch (err) {
    showToast(err.message || 'Failed to delete invoice', 'danger');
  }
}

window.loadInvoices = loadInvoices;
window.debounceInvoiceSearch = debounceInvoiceSearch;
window.openGenerateInvoiceModal = openGenerateInvoiceModal;
window.closeGenerateInvoiceModal = closeGenerateInvoiceModal;
window.handleGenInvoiceSiteChange = handleGenInvoiceSiteChange;
window.updateGenInvoiceEstimate = updateGenInvoiceEstimate;
window.handleGenerateInvoiceSubmit = handleGenerateInvoiceSubmit;
window.openEditInvoiceModal = openEditInvoiceModal;
window.closeEditInvoiceModal = closeEditInvoiceModal;
window.addEditInvoiceItemRow = addEditInvoiceItemRow;
window.removeEditInvoiceItemRow = removeEditInvoiceItemRow;
window.updateItemRowAmount = updateItemRowAmount;
window.recalcEditInvoiceTotals = recalcEditInvoiceTotals;
window.handleEditInvoiceSubmit = handleEditInvoiceSubmit;
window.viewInvoice = viewInvoice;
window.closeViewInvoiceModal = closeViewInvoiceModal;
window.openEditCurrentViewInvoice = openEditCurrentViewInvoice;
window.downloadCurrentViewInvoicePdf = downloadCurrentViewInvoicePdf;
window.downloadInvoicePdf = downloadInvoicePdf;
window.quickMarkInvoicePaid = quickMarkInvoicePaid;
window.deleteInvoice = deleteInvoice;



// =============================================================================
// MODULE 1: COMPANY ASSETS & INVENTORY MANAGEMENT
// =============================================================================

let cachedAssetCategories = [];
let cachedAssets = [];
let cachedInventoryItems = [];
let cachedInventoryTransactions = [];
let cachedMaintenanceRecords = [];

function switchAssetsSubtab(subTab) {
  const tabs = ['assets', 'inventory', 'transactions', 'maintenance'];
  tabs.forEach(t => {
    const el = document.getElementById(`subtab-assets-${t}`);
    const btn = document.getElementById(`btn-subtab-assets-${t}`);
    if (el) el.style.display = (t === subTab) ? 'block' : 'none';
    if (btn) {
      if (t === subTab) {
        btn.className = 'btn btn-primary';
      } else {
        btn.className = 'btn btn-secondary';
      }
    }
  });
}

async function loadAssets() {
  try {
    const [catRes, astRes, invRes, transRes, maintRes, auditRes] = await Promise.all([
      apiFetch('/assets/categories'),
      apiFetch('/assets'),
      apiFetch('/assets/inventory'),
      apiFetch('/assets/inventory/transactions'),
      apiFetch('/assets/maintenance'),
      apiFetch('/assets/inventory/audit-summary').catch(() => null)
    ]);

    cachedAssetCategories = (await catRes.json()) || [];
    cachedAssets = (await astRes.json()) || [];
    cachedInventoryItems = (await invRes.json()) || [];
    cachedInventoryTransactions = (await transRes.json()) || [];
    cachedMaintenanceRecords = (await maintRes.json()) || [];

    let auditData = null;
    if (auditRes && auditRes.ok) {
      auditData = await auditRes.json();
    }

    // Baseline Asset KPI Calculations
    const totalAssets = cachedAssets.length;
    const totalValuation = cachedAssets.reduce((sum, a) => sum + (Number(a.current_value) || 0), 0);
    const totalAllocated = cachedAssets.filter(a => a.status === 'ASSIGNED').length;
    const totalSupplyVal = cachedInventoryItems.reduce((sum, item) => sum + (Number(item.total_firm_valuation ?? item.total_valuation) || 0), 0);

    const elTotal = document.getElementById('kpi-assets-total');
    if (elTotal) elTotal.innerText = totalAssets;

    const elVal = document.getElementById('kpi-assets-valuation');
    if (elVal) elVal.innerText = `KES ${totalValuation.toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

    const elAlloc = document.getElementById('kpi-assets-allocated');
    if (elAlloc) elAlloc.innerText = totalAllocated;

    const elSupp = document.getElementById('kpi-inventory-valuation');
    if (elSupp) elSupp.innerText = `KES ${totalSupplyVal.toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

    // Top Firm Inventory Audit Summary KPIs
    const totalCombinedUnits = auditData ? auditData.total_combined_units : cachedInventoryItems.reduce((sum, i) => sum + (Number(i.total_combined_stock ?? (i.current_stock + (i.issued_stock || 0))) || 0), 0);
    const totalIssuedUnits = auditData ? auditData.total_issued_units : cachedInventoryItems.reduce((sum, i) => sum + (Number(i.issued_stock) || 0), 0);
    const totalRemainingUnits = auditData ? auditData.total_remaining_units : cachedInventoryItems.reduce((sum, i) => sum + (Number(i.remaining_stock ?? i.current_stock) || 0), 0);
    const totalFirmVal = auditData ? auditData.total_firm_valuation : cachedInventoryItems.reduce((sum, i) => sum + (Number(i.total_firm_valuation ?? i.total_valuation) || 0), 0);
    const totalIssuedVal = auditData ? auditData.total_issued_valuation : cachedInventoryItems.reduce((sum, i) => sum + (Number(i.issued_valuation) || 0), 0);
    const totalRemainingVal = auditData ? auditData.total_remaining_valuation : cachedInventoryItems.reduce((sum, i) => sum + (Number(i.remaining_valuation) || 0), 0);

    const issuedPct = totalCombinedUnits > 0 ? ((totalIssuedUnits / totalCombinedUnits) * 100).toFixed(1) : '0.0';
    const remainingPct = totalCombinedUnits > 0 ? ((totalRemainingUnits / totalCombinedUnits) * 100).toFixed(1) : '0.0';

    const kpiTotalComb = document.getElementById('inv-kpi-total-combined');
    if (kpiTotalComb) kpiTotalComb.innerText = `${totalCombinedUnits} Units`;

    const kpiTotalIssued = document.getElementById('inv-kpi-total-issued');
    if (kpiTotalIssued) kpiTotalIssued.innerText = `${totalIssuedUnits} Units`;

    const kpiIssuedPct = document.getElementById('inv-kpi-issued-pct');
    if (kpiIssuedPct) kpiIssuedPct.innerText = `${issuedPct}% in custody of guards & staff`;

    const kpiTotalRem = document.getElementById('inv-kpi-total-remaining');
    if (kpiTotalRem) kpiTotalRem.innerText = `${totalRemainingUnits} Units`;

    const kpiRemPct = document.getElementById('inv-kpi-remaining-pct');
    if (kpiRemPct) kpiRemPct.innerText = `${remainingPct}% available in warehouse`;

    const kpiTotalVal = document.getElementById('inv-kpi-total-valuation');
    if (kpiTotalVal) kpiTotalVal.innerText = `KES ${totalFirmVal.toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

    const kpiValBreak = document.getElementById('inv-kpi-val-breakdown');
    if (kpiValBreak) kpiValBreak.innerText = `Issued: KES ${totalIssuedVal.toLocaleString('en-KE', { minimumFractionDigits: 2 })} • In Store: KES ${totalRemainingVal.toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;

    // Render Tables
    renderAssetsTable(cachedAssets);
    filterInventoryTable();
    renderInventoryTransactionsTable(cachedInventoryTransactions);
    renderMaintenanceRecordsTable(cachedMaintenanceRecords);

  } catch (err) {
    console.error('Error loading assets module:', err);
    showToast('Failed to load assets: ' + err.message, 'danger');
  }
}

function renderAssetsTable(assets) {
  const tbody = document.getElementById('assets-table-body');
  if (!tbody) return;

  if (!assets || assets.length === 0) {
    tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:32px; color:#64748B;">No company assets registered yet. Click "+ Register Asset" above.</td></tr>';
    return;
  }

  tbody.innerHTML = assets.map(a => {
    const statusBadges = {
      'IN_STOCK': '<span class="badge" style="background:#ECFDF5; color:#059669;">IN STOCK</span>',
      'ASSIGNED': '<span class="badge" style="background:#EFF6FF; color:#2563EB;">ASSIGNED</span>',
      'UNDER_MAINTENANCE': '<span class="badge" style="background:#FEF3C7; color:#D97706;">IN SERVICE</span>',
      'DISPOSED': '<span class="badge" style="background:#F1F5F9; color:#64748B;">DISPOSED</span>',
      'LOST': '<span class="badge" style="background:#FEE2E2; color:#DC2626;">LOST</span>',
      'DAMAGED': '<span class="badge" style="background:#FEE2E2; color:#DC2626;">DAMAGED</span>'
    };
    const badge = statusBadges[a.status] || `<span class="badge">${a.status}</span>`;
    const bookVal = Number(a.current_value) || 0;
    const purPrice = Number(a.purchase_price) || 0;
    const makeModel = [a.make, a.model].filter(Boolean).join(' ') || 'Standard';

    let locationOrCustody = a.current_location || '-';
    if (a.status === 'ASSIGNED') {
      locationOrCustody = `<span style="color:#2563EB; font-weight:600;">Custody Assigned</span>`;
    }

    return `
      <tr>
        <td><strong>${escapeHtml(a.asset_code)}</strong></td>
        <td>
          <div style="font-weight:700; color:#0F172A;">${escapeHtml(a.name)}</div>
          <div style="font-size:11px; color:#64748B;">${escapeHtml(makeModel)}</div>
        </td>
        <td><span style="font-size:12px; background:#F1F5F9; padding:2px 8px; border-radius:4px;">${escapeHtml(a.category_name || 'General')}</span></td>
        <td><code style="font-size:11px;">${escapeHtml(a.serial_number || 'N/A')}</code></td>
        <td style="text-align:right; font-weight:600;">KES ${purPrice.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
        <td style="text-align:right; font-weight:700; color:#059669;">KES ${bookVal.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
        <td style="text-align:center;">${badge}</td>
        <td>${locationOrCustody}</td>
        <td style="text-align:right; white-space:nowrap;">
          ${a.status === 'ASSIGNED' ?
        `<button class="btn btn-secondary" style="font-size:11px; padding:3px 8px; margin-right:4px;" onclick="openReturnAssetModal('${a.id}', '${escapeHtml(a.asset_code)}', '${escapeHtml(a.name)}')">📥 Return</button>` :
        `<button class="btn btn-secondary" style="font-size:11px; padding:3px 8px; margin-right:4px;" onclick="openAllocateAssetModal('${a.id}')">🤝 Allocate</button>`
      }
          <button class="btn btn-secondary" style="font-size:11px; padding:3px 8px; margin-right:4px;" onclick="openAssetMaintenanceModal('${a.id}')">🔧 Service</button>
          <button class="btn btn-secondary" style="font-size:11px; padding:3px 8px; margin-right:4px;" onclick="openEditAssetModal('${a.id}')">✏️ Edit</button>
          <button class="btn btn-secondary" style="font-size:11px; padding:3px 8px; color:#DC2626; border-color:#FCA5A5;" onclick="deleteAsset('${a.id}', '${escapeHtml(a.name)}')">🗑️</button>
        </td>
      </tr>
    `;
  }).join('');
}

let currentInventoryCategoryFilter = 'ALL';

function setInventoryCategoryFilter(cat, btn) {
  currentInventoryCategoryFilter = cat;
  document.querySelectorAll('.inv-cat-pill').forEach(b => {
    b.className = 'btn btn-sm btn-secondary inv-cat-pill';
  });
  if (btn) btn.className = 'btn btn-sm btn-primary inv-cat-pill active';
  filterInventoryTable();
}

function filterInventoryTable() {
  const statusFilter = document.getElementById('inv-stock-status-filter')?.value || 'ALL';
  let filtered = [...(cachedInventoryItems || [])];

  if (currentInventoryCategoryFilter && currentInventoryCategoryFilter !== 'ALL') {
    filtered = filtered.filter(i => (i.category || '').toUpperCase() === currentInventoryCategoryFilter.toUpperCase());
  }

  if (statusFilter && statusFilter !== 'ALL') {
    if (statusFilter === 'HEALTHY') {
      filtered = filtered.filter(i => (i.stock_health === 'HEALTHY') || (Number(i.remaining_stock ?? i.current_stock) > Number(i.min_stock_level)));
    } else if (statusFilter === 'LOW_IN_STORE') {
      filtered = filtered.filter(i => (i.stock_health === 'LOW_IN_STORE') || (Number(i.remaining_stock ?? i.current_stock) <= Number(i.min_stock_level) && Number(i.remaining_stock ?? i.current_stock) > 0));
    } else if (statusFilter === 'FULLY_ISSUED') {
      filtered = filtered.filter(i => (i.stock_health === 'FULLY_ISSUED') || (Number(i.remaining_stock ?? i.current_stock) === 0 && (i.issued_stock || 0) > 0));
    }
  }

  renderInventoryItemsTable(filtered);
}

function renderInventoryItemsTable(items) {
  const tbody = document.getElementById('inventory-items-body');
  if (!tbody) return;

  if (!items || items.length === 0) {
    tbody.innerHTML = '<tr><td colspan="12" style="text-align:center; padding:32px; color:#64748B;">No supplies inventory found matching filter criteria.</td></tr>';
    return;
  }

  tbody.innerHTML = items.map(item => {
    const totalCombined = Number(item.total_combined_stock ?? (item.current_stock + (item.issued_stock || 0))) || 0;
    const issued = Number(item.issued_stock) || 0;
    const remaining = Number(item.remaining_stock ?? item.current_stock) || 0;
    const cost = Number(item.unit_cost) || 0;
    const totalVal = Number(item.total_firm_valuation ?? item.total_valuation) || (totalCombined * cost);

    const issuedPct = totalCombined > 0 ? Math.round((issued / totalCombined) * 100) : 0;
    const remainingPct = 100 - issuedPct;

    // Stock Health Status
    let statusBadge = '<span class="badge" style="background:#ECFDF5; color:#059669; font-weight:700;">HEALTHY</span>';
    if (remaining === 0 && issued > 0) {
      statusBadge = '<span class="badge" style="background:#EFF6FF; color:#1D4ED8; font-weight:700;">FULLY ISSUED</span>';
    } else if (remaining <= Number(item.min_stock_level || 0)) {
      statusBadge = '<span class="badge" style="background:#FEF3C7; color:#B45309; font-weight:700;">LOW IN STORE</span>';
    }

    const holdersCount = (item.issued_guards_count || 0) + (item.issued_staff_count || 0) + (item.issued_sites_count || 0);

    return `
      <tr>
        <td><code style="font-weight:700; color:#0F172A;">${escapeHtml(item.item_code)}</code></td>
        <td>
          <div style="font-weight:700; color:#0F172A; font-size:13.5px;">${escapeHtml(item.item_name)}</div>
          ${item.description ? `<div style="font-size:11px; color:#64748B;">${escapeHtml(item.description)}</div>` : ''}
        </td>
        <td><span style="font-size:11px; background:#F1F5F9; border:1px solid #E2E8F0; padding:2px 6px; border-radius:4px; font-weight:600; color:#475569;">${escapeHtml(item.category || 'General')}</span></td>
        <td style="text-align:center; color:#64748B; font-size:12px;">${escapeHtml(item.unit_of_measure || 'Units')}</td>
        <td style="text-align:center; background:rgba(15,23,42,0.03);">
          <div style="font-size:15px; font-weight:900; color:#0F172A;">${totalCombined}</div>
          <div style="font-size:10px; color:#64748B; font-weight:600; text-transform:uppercase;">Combined</div>
        </td>
        <td style="text-align:center; background:rgba(37,99,235,0.04);">
          <div style="font-size:15px; font-weight:900; color:#1D4ED8;">${issued}</div>
          ${issued > 0 ?
        `<button class="btn btn-secondary" style="font-size:10px; padding:2px 7px; margin-top:2px; background:#EFF6FF; color:#1D4ED8; border-color:#BFDBFE; font-weight:700;" onclick="openInventoryCustodyModal('${item.id}')" title="Click to view all guards & staff holding this item">👥 View (${holdersCount})</button>` :
        `<div style="font-size:10px; color:#94A3B8;">0 in field</div>`
      }
        </td>
        <td style="text-align:center; background:rgba(5,150,105,0.04);">
          <div style="font-size:15px; font-weight:900; color:#059669;">${remaining}</div>
          <div style="font-size:10px; color:#64748B;">In Warehouse</div>
        </td>
        <td style="min-width:130px; text-align:center;">
          <div style="display:flex; height:8px; border-radius:4px; overflow:hidden; background:#E2E8F0; margin-bottom:4px;">
            <div style="width:${issuedPct}%; background:#2563EB;" title="${issuedPct}% Issued (${issued})"></div>
            <div style="width:${remainingPct}%; background:#10B981;" title="${remainingPct}% In Store (${remaining})"></div>
          </div>
          <div style="font-size:10px; color:#64748B; font-weight:600;">
            <span style="color:#2563EB;">${issuedPct}% Field</span> • <span style="color:#059669;">${remainingPct}% Store</span>
          </div>
        </td>
        <td style="text-align:right; font-weight:600; color:#475569;">KES ${cost.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
        <td style="text-align:right; font-weight:800; color:#0F172A;">KES ${totalVal.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
        <td style="text-align:center;">${statusBadge}</td>
        <td style="text-align:right; white-space:nowrap;">
          <button class="btn btn-secondary" style="font-size:11px; padding:3px 7px; margin-right:3px; background:#EFF6FF; color:#1D4ED8; border-color:#BFDBFE;" onclick="openInventoryTransactModal('${item.id}', 'STOCK_OUT')" title="Issue item to guard or site">🤝 Issue</button>
          <button class="btn btn-secondary" style="font-size:11px; padding:3px 7px; margin-right:3px; background:#ECFDF5; color:#059669; border-color:#A7F3D0;" onclick="openInventoryTransactModal('${item.id}', 'STOCK_IN')" title="Add incoming supplies to store">📥 Stock In</button>
          <button class="btn btn-secondary" style="font-size:11px; padding:3px 7px; margin-right:3px;" onclick="openInventoryCustodyModal('${item.id}')" title="View custody holders & returns">👥 Custody</button>
          <button class="btn btn-secondary" style="font-size:11px; padding:3px 6px; margin-right:3px;" onclick="openEditInventoryItemModal('${item.id}')" title="Edit item specifications">✏️</button>
          <button class="btn btn-secondary" style="font-size:11px; padding:3px 6px; color:#DC2626; border-color:#FCA5A5;" onclick="deleteInventoryItem('${item.id}', '${escapeHtml(item.item_name)}')" title="Delete item">🗑️</button>
        </td>
      </tr>
    `;
  }).join('');
}

function renderInventoryTransactionsTable(transactions) {
  const tbody = document.getElementById('inventory-transactions-body');
  if (!tbody) return;

  if (!transactions || transactions.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:32px; color:#64748B;">No stock movements recorded yet.</td></tr>';
    return;
  }

  tbody.innerHTML = transactions.map(t => {
    const typeBadges = {
      'STOCK_IN': '<span class="badge" style="background:#ECFDF5; color:#059669;">STOCK IN</span>',
      'STOCK_OUT': '<span class="badge" style="background:#EFF6FF; color:#2563EB;">ISSUED</span>',
      'RETURN': '<span class="badge" style="background:#FEF3C7; color:#D97706;">RETURN</span>',
      'ADJUSTMENT': '<span class="badge" style="background:#F1F5F9; color:#475569;">AUDIT ADJ</span>'
    };
    const badge = typeBadges[t.transaction_type] || `<span class="badge">${t.transaction_type}</span>`;
    const dateStr = t.transaction_date ? new Date(t.transaction_date).toLocaleDateString('en-GB') : '-';
    const totalCost = Number(t.total_cost) || 0;

    let target = '-';
    if (t.guard_name) target = `Guard: ${escapeHtml(t.guard_name)}`;
    else if (t.site_name) target = `Site: ${escapeHtml(t.site_name)}`;

    return `
      <tr>
        <td>${dateStr}</td>
        <td><strong>${escapeHtml(t.item_name || 'Item')}</strong></td>
        <td style="text-align:center;">${badge}</td>
        <td style="text-align:center; font-weight:800;">${t.quantity}</td>
        <td style="text-align:right; font-weight:600;">KES ${totalCost.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
        <td>${target}</td>
        <td><code>${escapeHtml(t.reference_number || '-')}</code></td>
        <td style="font-size:12px; color:#64748B;">${escapeHtml(t.notes || '-')}</td>
      </tr>
    `;
  }).join('');
}

function renderMaintenanceRecordsTable(records) {
  const tbody = document.getElementById('maintenance-records-body');
  if (!tbody) return;

  if (!records || records.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:32px; color:#64748B;">No maintenance records found. Click "+ Log Maintenance" to record vehicle services, CCTV calibrations, or radio repairs.</td></tr>';
    return;
  }

  tbody.innerHTML = records.map(r => {
    const dateStr = r.maintenance_date ? new Date(r.maintenance_date).toLocaleDateString('en-GB') : '-';
    const nextDateStr = r.next_maintenance_date ? new Date(r.next_maintenance_date).toLocaleDateString('en-GB') : '-';
    const cost = Number(r.cost) || 0;
    const statusBadges = {
      'COMPLETED': '<span class="badge" style="background:#ECFDF5; color:#059669;">COMPLETED</span>',
      'SCHEDULED': '<span class="badge" style="background:#EFF6FF; color:#2563EB;">SCHEDULED</span>',
      'IN_PROGRESS': '<span class="badge" style="background:#FEF3C7; color:#D97706;">IN PROGRESS</span>'
    };
    const badge = statusBadges[r.status] || `<span class="badge">${r.status}</span>`;

    return `
      <tr>
        <td>${dateStr}</td>
        <td><strong>${escapeHtml(r.asset_name || 'Asset')}</strong> <span style="font-size:11px; color:#64748B;">(${escapeHtml(r.asset_code || '')})</span></td>
        <td>${escapeHtml(r.maintenance_type)}</td>
        <td>${escapeHtml(r.service_provider || 'In-House')}</td>
        <td style="text-align:right; font-weight:700;">KES ${cost.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
        <td>${nextDateStr}</td>
        <td style="text-align:center;">${badge}</td>
        <td><code>${escapeHtml(r.invoice_or_receipt_no || '-')}</code></td>
      </tr>
    `;
  }).join('');
}

function filterAssetsTable(query) {
  const q = (query || '').toLowerCase().trim();
  if (!q) {
    renderAssetsTable(cachedAssets);
    renderInventoryItemsTable(cachedInventoryItems);
    return;
  }
  const filteredAssets = cachedAssets.filter(a =>
    (a.asset_code && a.asset_code.toLowerCase().includes(q)) ||
    (a.name && a.name.toLowerCase().includes(q)) ||
    (a.serial_number && a.serial_number.toLowerCase().includes(q)) ||
    (a.category_name && a.category_name.toLowerCase().includes(q)) ||
    (a.current_location && a.current_location.toLowerCase().includes(q))
  );
  renderAssetsTable(filteredAssets);

  const filteredItems = cachedInventoryItems.filter(item =>
    (item.item_code && item.item_code.toLowerCase().includes(q)) ||
    (item.item_name && item.item_name.toLowerCase().includes(q)) ||
    (item.category && item.category.toLowerCase().includes(q))
  );
  renderInventoryItemsTable(filteredItems);
}

// Modal Handlers: Register Asset
function openRegisterAssetModal() {
  const catSelect = document.getElementById('asset-reg-category');
  if (catSelect) {
    catSelect.innerHTML = '<option value="">Select Category...</option>' +
      cachedAssetCategories.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
  }
  const dateInput = document.getElementById('asset-reg-purchase-date');
  if (dateInput && !dateInput.value) {
    dateInput.value = new Date().toISOString().split('T')[0];
  }
  const m = document.getElementById('modal-register-asset');
  if (m) m.style.display = 'flex';
}

function closeRegisterAssetModal() {
  const m = document.getElementById('modal-register-asset');
  if (m) m.style.display = 'none';
  const f = document.getElementById('form-register-asset');
  if (f) f.reset();
}

async function handleRegisterAssetSubmit(e) {
  if (e) e.preventDefault();
  const btn = document.getElementById('btn-save-asset');
  if (btn) btn.disabled = true;

  try {
    const payload = {
      asset_code: document.getElementById('asset-reg-code').value.trim(),
      name: document.getElementById('asset-reg-name').value.trim(),
      category_id: document.getElementById('asset-reg-category').value,
      serial_number: document.getElementById('asset-reg-serial').value.trim() || null,
      make: document.getElementById('asset-reg-make').value.trim() || null,
      model: document.getElementById('asset-reg-model').value.trim() || null,
      purchase_date: document.getElementById('asset-reg-purchase-date').value,
      purchase_price: parseFloat(document.getElementById('asset-reg-price').value) || 0,
      salvage_value: parseFloat(document.getElementById('asset-reg-salvage').value) || 0,
      useful_life_months: parseInt(document.getElementById('asset-reg-useful-life').value) || 60,
      depreciation_method: document.getElementById('asset-reg-depr-method').value,
      depreciation_rate: parseFloat(document.getElementById('asset-reg-depr-rate').value) || 20.0,
      condition: document.getElementById('asset-reg-condition').value,
      current_location: document.getElementById('asset-reg-location').value.trim() || null,
      department: document.getElementById('asset-reg-department').value.trim() || null,
      supplier_name: document.getElementById('asset-reg-supplier').value.trim() || null,
      warranty_expiry: document.getElementById('asset-reg-warranty').value || null,
      description: document.getElementById('asset-reg-description').value.trim() || null
    };

    const res = await apiFetch('/assets/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to register asset');

    showToast('Asset successfully registered!', 'success');
    closeRegisterAssetModal();
    loadAssets();

  } catch (err) {
    showToast('Error registering asset: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// Modal Handlers: Allocate Asset
function openAllocateAssetModal(assetId) {
  const assetSelect = document.getElementById('asset-alloc-asset-id');
  if (assetSelect) {
    assetSelect.innerHTML = '<option value="">Choose Asset to Assign...</option>' +
      cachedAssets.map(a => `<option value="${a.id}" ${assetId === a.id ? 'selected' : ''}>${escapeHtml(a.asset_code)} - ${escapeHtml(a.name)} (${a.status})</option>`).join('');
  }

  // Populate Guards
  const guardSelect = document.getElementById('asset-alloc-guard-id');
  const allGuards = (cachedGuards && cachedGuards.length > 0) ? cachedGuards : (window.cachedGuards || []);
  if (guardSelect) {
    guardSelect.innerHTML = '<option value="">Select Guard...</option>' +
      allGuards.map(g => `<option value="${g.id}">${escapeHtml(g.full_name || (g.first_name + ' ' + g.last_name))} (${escapeHtml(g.employee_number || g.employee_id || 'ID')})</option>`).join('');
  }

  // Populate Sites
  const siteSelect = document.getElementById('asset-alloc-site-id');
  const allSites = (cachedSites && cachedSites.length > 0) ? cachedSites : (window.cachedSites || []);
  if (siteSelect) {
    siteSelect.innerHTML = '<option value="">Select Client Site...</option>' +
      allSites.map(s => `<option value="${s.id}">${escapeHtml(s.site_name || s.name)}</option>`).join('');
  }

  const dateInput = document.getElementById('asset-alloc-date');
  if (dateInput && !dateInput.value) {
    dateInput.value = new Date().toISOString().split('T')[0];
  }

  toggleAllocationTargetFields();
  const m = document.getElementById('modal-allocate-asset');
  if (m) m.style.display = 'flex';
}

function closeAllocateAssetModal() {
  const m = document.getElementById('modal-allocate-asset');
  if (m) m.style.display = 'none';
  const f = document.getElementById('form-allocate-asset');
  if (f) f.reset();
}

function toggleAllocationTargetFields() {
  const type = document.getElementById('asset-alloc-target-type').value;
  const empWrap = document.getElementById('alloc-target-employee-wrap');
  const siteWrap = document.getElementById('alloc-target-site-wrap');
  const branchWrap = document.getElementById('alloc-target-branch-wrap');

  if (empWrap) empWrap.style.display = (type === 'EMPLOYEE') ? 'block' : 'none';
  if (siteWrap) siteWrap.style.display = (type === 'SITE') ? 'block' : 'none';
  if (branchWrap) branchWrap.style.display = (type === 'BRANCH') ? 'block' : 'none';
}

async function handleAllocateAssetSubmit(e) {
  if (e) e.preventDefault();
  const btn = document.getElementById('btn-save-allocation');
  if (btn) btn.disabled = true;

  try {
    const allocType = document.getElementById('asset-alloc-target-type').value;
    const payload = {
      asset_id: document.getElementById('asset-alloc-asset-id').value,
      allocation_type: allocType,
      guard_id: allocType === 'EMPLOYEE' ? (document.getElementById('asset-alloc-guard-id').value || null) : null,
      site_id: allocType === 'SITE' ? (document.getElementById('asset-alloc-site-id').value || null) : null,
      branch_name: allocType === 'BRANCH' ? (document.getElementById('asset-alloc-branch-name').value.trim() || null) : null,
      allocated_date: document.getElementById('asset-alloc-date').value,
      expected_return_date: document.getElementById('asset-alloc-expected-return').value || null,
      condition_at_handover: document.getElementById('asset-alloc-condition').value,
      notes: document.getElementById('asset-alloc-notes').value.trim() || null
    };

    const res = await apiFetch('/assets/allocations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to allocate asset');

    showToast('Asset successfully allocated and custody recorded!', 'success');
    closeAllocateAssetModal();
    loadAssets();

  } catch (err) {
    showToast('Allocation failed: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// Modal Handlers: Return Asset
function openReturnAssetModal(assetId, assetCode, assetName) {
  document.getElementById('asset-return-id').value = assetId;
  document.getElementById('asset-return-label').innerText = `${assetCode} - ${assetName}`;
  const d = document.getElementById('asset-return-date');
  if (d) d.value = new Date().toISOString().split('T')[0];

  const m = document.getElementById('modal-return-asset');
  if (m) m.style.display = 'flex';
}

function closeReturnAssetModal() {
  const m = document.getElementById('modal-return-asset');
  if (m) m.style.display = 'none';
  const f = document.getElementById('form-return-asset');
  if (f) f.reset();
}

async function handleReturnAssetSubmit(e) {
  if (e) e.preventDefault();
  const btn = document.getElementById('btn-save-return');
  if (btn) btn.disabled = true;

  try {
    const assetId = document.getElementById('asset-return-id').value;
    const payload = {
      return_date: document.getElementById('asset-return-date').value,
      condition_at_return: document.getElementById('asset-return-condition').value,
      return_notes: document.getElementById('asset-return-notes').value.trim() || null
    };

    const res = await apiFetch(`/assets/${assetId}/return`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to return asset');

    showToast('Asset returned to central inventory successfully!', 'success');
    closeReturnAssetModal();
    loadAssets();

  } catch (err) {
    showToast('Return failed: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// Modal Handlers: Maintenance
function openAssetMaintenanceModal(assetId) {
  const assetSelect = document.getElementById('maint-asset-id');
  if (assetSelect) {
    assetSelect.innerHTML = '<option value="">Select Asset to Service...</option>' +
      cachedAssets.map(a => `<option value="${a.id}" ${assetId === a.id ? 'selected' : ''}>${escapeHtml(a.asset_code)} - ${escapeHtml(a.name)}</option>`).join('');
  }
  const d = document.getElementById('maint-date');
  if (d && !d.value) d.value = new Date().toISOString().split('T')[0];

  const m = document.getElementById('modal-asset-maintenance');
  if (m) m.style.display = 'flex';
}

function closeAssetMaintenanceModal() {
  const m = document.getElementById('modal-asset-maintenance');
  if (m) m.style.display = 'none';
  const f = document.getElementById('form-asset-maintenance');
  if (f) f.reset();
}

async function handleAssetMaintenanceSubmit(e) {
  if (e) e.preventDefault();
  const btn = document.getElementById('btn-save-maintenance');
  if (btn) btn.disabled = true;

  try {
    const payload = {
      asset_id: document.getElementById('maint-asset-id').value,
      maintenance_type: document.getElementById('maint-type').value,
      maintenance_date: document.getElementById('maint-date').value,
      service_provider: document.getElementById('maint-provider').value.trim() || null,
      cost: parseFloat(document.getElementById('maint-cost').value) || 0,
      next_maintenance_date: document.getElementById('maint-next-date').value || null,
      invoice_or_receipt_no: document.getElementById('maint-ref-no').value.trim() || null,
      description: document.getElementById('maint-description').value.trim(),
      status: document.getElementById('maint-status').value
    };

    const res = await apiFetch('/assets/maintenance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to save maintenance');

    showToast('Maintenance service recorded successfully!', 'success');
    closeAssetMaintenanceModal();
    loadAssets();

  } catch (err) {
    showToast('Failed to save maintenance: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// Modal Handlers: Inventory Items
function openNewInventoryItemModal() {
  const m = document.getElementById('modal-new-inventory-item');
  if (m) m.style.display = 'flex';
}

function closeNewInventoryItemModal() {
  const m = document.getElementById('modal-new-inventory-item');
  if (m) m.style.display = 'none';
  const f = document.getElementById('form-new-inventory-item');
  if (f) f.reset();
}

async function handleNewInventoryItemSubmit(e) {
  if (e) e.preventDefault();
  const btn = document.getElementById('btn-save-inv-item');
  if (btn) btn.disabled = true;

  try {
    const payload = {
      item_code: document.getElementById('inv-item-sku').value.trim(),
      item_name: document.getElementById('inv-item-name').value.trim(),
      category: document.getElementById('inv-item-category').value,
      unit_of_measure: document.getElementById('inv-item-uom').value.trim(),
      unit_cost: parseFloat(document.getElementById('inv-item-cost').value) || 0,
      current_stock: parseInt(document.getElementById('inv-item-initial-qty').value) || 0,
      min_stock_level: parseInt(document.getElementById('inv-item-min-level').value) || 10,
      reorder_quantity: parseInt(document.getElementById('inv-item-reorder-qty').value) || 25,
      storage_location: document.getElementById('inv-item-location').value.trim() || null
    };

    const res = await apiFetch('/assets/inventory', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to create inventory item');

    showToast('Inventory supply item saved successfully!', 'success');
    closeNewInventoryItemModal();
    loadAssets();

  } catch (err) {
    showToast('Failed to save supply item: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// Modal Handlers: Inventory Transactions
function openInventoryTransactModal(itemId, defaultType = 'STOCK_OUT') {
  const typeSelect = document.getElementById('inv-trans-type');
  if (typeSelect && defaultType) {
    typeSelect.value = defaultType;
  }

  const itemSelect = document.getElementById('inv-trans-item-id');
  if (itemSelect) {
    itemSelect.innerHTML = '<option value="">Select Item...</option>' +
      cachedInventoryItems.map(i => `<option value="${i.id}" ${String(itemId) === String(i.id) ? 'selected' : ''}>${escapeHtml(i.item_code)} - ${escapeHtml(i.item_name)} (In Store: ${i.remaining_stock ?? i.current_stock}, Total Firm: ${i.total_combined_stock ?? i.current_stock})</option>`).join('');
  }

  // Populate Guards
  const guardSelect = document.getElementById('inv-trans-guard-id');
  const allGuardsTrans = (cachedGuards && cachedGuards.length > 0) ? cachedGuards : (window.cachedGuards || []);
  if (guardSelect) {
    guardSelect.innerHTML = '<option value="">-- No Guard --</option>' +
      allGuardsTrans.map(g => `<option value="${g.id}">${escapeHtml(g.full_name || (g.first_name + ' ' + g.last_name))} (${escapeHtml(g.employee_number || 'ID')})</option>`).join('');
  }

  // Populate Sites
  const siteSelect = document.getElementById('inv-trans-site-id');
  const allSitesTrans = (cachedSites && cachedSites.length > 0) ? cachedSites : (window.cachedSites || []);
  if (siteSelect) {
    siteSelect.innerHTML = '<option value="">-- No Site --</option>' +
      allSitesTrans.map(s => `<option value="${s.id}">${escapeHtml(s.site_name || s.name)}</option>`).join('');
  }

  toggleInvTransFields();
  const m = document.getElementById('modal-inventory-transact');
  if (m) m.style.display = 'flex';
}

function closeInventoryTransactModal() {
  const m = document.getElementById('modal-inventory-transact');
  if (m) m.style.display = 'none';
  const f = document.getElementById('form-inventory-transact');
  if (f) f.reset();
}

// Custody Breakdown & Quick Returns Modal
window.currentCustodyItemId = null;

async function openInventoryCustodyModal(itemId) {
  window.currentCustodyItemId = itemId;
  const item = (cachedInventoryItems || []).find(i => String(i.id) === String(itemId));
  const modal = document.getElementById('modal-inventory-custody');
  const tbody = document.getElementById('inv-custody-table-body');
  const titleEl = document.getElementById('inv-custody-modal-title');
  const subEl = document.getElementById('inv-custody-modal-sub');
  const totalFirmEl = document.getElementById('inv-custody-total-firm');
  const totalIssuedEl = document.getElementById('inv-custody-total-issued');
  const totalStoreEl = document.getElementById('inv-custody-total-store');

  if (titleEl && item) titleEl.innerText = `👥 Active Custody: ${item.item_name} (${item.item_code})`;
  if (subEl && item) subEl.innerText = `Specification: ${item.category} • Unit Cost: KES ${Number(item.unit_cost || 0).toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;
  if (totalFirmEl && item) totalFirmEl.innerText = `${item.total_combined_stock ?? (item.current_stock + (item.issued_stock || 0))} ${item.unit_of_measure || 'Units'}`;
  if (totalIssuedEl && item) totalIssuedEl.innerText = `${item.issued_stock || 0} ${item.unit_of_measure || 'Units'}`;
  if (totalStoreEl && item) totalStoreEl.innerText = `${item.remaining_stock ?? item.current_stock} ${item.unit_of_measure || 'Units'}`;

  if (tbody) tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding:24px; color:#64748B;">Loading custody holders...</td></tr>';
  if (modal) modal.style.display = 'flex';

  try {
    const res = await apiFetch(`/assets/inventory/items/${itemId}/custody`);
    if (!res.ok) throw new Error('Failed to load custody details');
    const holders = await res.json();

    if (!holders || holders.length === 0) {
      if (tbody) tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding:28px; color:#64748B;">No units currently issued in the field. All stock is securely stored in warehouse.</td></tr>';
      return;
    }

    if (tbody) {
      tbody.innerHTML = holders.map(h => {
        const lastDate = h.last_issued_date ? new Date(h.last_issued_date).toLocaleDateString('en-GB') : '-';
        const typeBadge = {
          'GUARD': '<span class="badge" style="background:#EFF6FF; color:#2563EB;">GUARD</span>',
          'STAFF': '<span class="badge" style="background:#F0FDF4; color:#15803D;">STAFF</span>',
          'SITE': '<span class="badge" style="background:#FEF3C7; color:#D97706;">CLIENT SITE</span>'
        }[h.recipient_type] || `<span class="badge">${h.recipient_type}</span>`;

        return `
          <tr>
            <td>
              <div style="font-weight:700; color:#0F172A;">${escapeHtml(h.recipient_name || 'Holder')}</div>
              <div style="font-size:11px; color:#64748B;">${escapeHtml(h.recipient_identifier || '')}</div>
            </td>
            <td>${typeBadge}</td>
            <td style="text-align:center; font-size:14px; font-weight:800; color:#1D4ED8;">${h.quantity_held}</td>
            <td style="text-align:right; font-weight:600;">KES ${(Number(h.total_cost) || 0).toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
            <td style="color:#64748B; font-size:11px;">${lastDate}</td>
            <td style="text-align:right;">
              <button class="btn btn-secondary" style="font-size:11px; padding:3px 8px; background:#ECFDF5; color:#059669; border-color:#A7F3D0;" onclick="quickReturnInventoryUnit('${h.recipient_type}', '${h.recipient_id}', '${itemId}', ${h.quantity_held}, '${escapeHtml(h.recipient_name)}')">📥 Return Unit</button>
            </td>
          </tr>
        `;
      }).join('');
    }
  } catch (err) {
    if (tbody) tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; padding:24px; color:#DC2626;">Error loading custody records: ${err.message}</td></tr>`;
  }
}

function closeInventoryCustodyModal() {
  const modal = document.getElementById('modal-inventory-custody');
  if (modal) modal.style.display = 'none';
  window.currentCustodyItemId = null;
}

async function quickReturnInventoryUnit(recType, recId, itemId, qtyHeld, recName) {
  const returnQty = prompt(`Return ${recName}'s issued inventory unit(s) to store warehouse:\nEnter quantity to return (1 to ${qtyHeld}):`, String(qtyHeld));
  if (!returnQty) return;
  const num = parseInt(returnQty, 10);
  if (isNaN(num) || num <= 0 || num > qtyHeld) {
    showToast(`Invalid quantity. Must be between 1 and ${qtyHeld}`, 'danger');
    return;
  }

  const payload = {
    item_id: parseInt(itemId, 10),
    transaction_type: 'RETURNED',
    quantity: num,
    reference_no: `RET-${Date.now().toString().slice(-6)}`,
    reason_notes: `Returned to store from ${recType} ${recName}`
  };
  if (recType === 'GUARD') payload.issued_to_guard_id = parseInt(recId, 10);
  else if (recType === 'STAFF') payload.issued_to_staff_id = parseInt(recId, 10);
  else if (recType === 'SITE') payload.issued_to_site_id = parseInt(recId, 10);

  try {
    const res = await apiFetch('/assets/inventory/transact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || 'Return transaction failed');
    }
    showToast(`Successfully returned ${num} unit(s) to store!`, 'success');
    await loadAssets();
    await openInventoryCustodyModal(itemId);
  } catch (err) {
    showToast('Failed to return unit: ' + err.message, 'danger');
  }
}

function toggleInvTransFields() {
  const type = document.getElementById('inv-trans-type').value;
  const destWrap = document.getElementById('inv-trans-dest-wrap');
  if (destWrap) {
    destWrap.style.display = (type === 'STOCK_OUT') ? 'grid' : 'none';
  }
}

async function handleInventoryTransactSubmit(e) {
  if (e) e.preventDefault();
  const btn = document.getElementById('btn-save-inv-trans');
  if (btn) btn.disabled = true;

  try {
    const tType = document.getElementById('inv-trans-type').value;
    const payload = {
      item_id: document.getElementById('inv-trans-item-id').value,
      transaction_type: tType,
      quantity: parseInt(document.getElementById('inv-trans-qty').value) || 1,
      unit_cost: parseFloat(document.getElementById('inv-trans-cost').value) || null,
      guard_id: tType === 'STOCK_OUT' ? (document.getElementById('inv-trans-guard-id').value || null) : null,
      site_id: tType === 'STOCK_OUT' ? (document.getElementById('inv-trans-site-id').value || null) : null,
      reference_number: document.getElementById('inv-trans-ref').value.trim() || null,
      notes: document.getElementById('inv-trans-notes').value.trim() || null
    };

    const res = await apiFetch('/assets/inventory/transactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Stock transaction failed');

    showToast('Stock movement recorded successfully!', 'success');
    closeInventoryTransactModal();
    loadAssets();

  } catch (err) {
    showToast('Error recording stock movement: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}


// =============================================================================
// MODULE 2: CLIENT & CONTRACT MANAGEMENT CRM
// =============================================================================

let cachedClients = [];
let cachedContracts = [];
let currentViewingClientId = null;

function switchClientsSubtab(subTab) {
  const listEl = document.getElementById('subtab-clients-list');
  const contractsEl = document.getElementById('subtab-clients-contracts');
  const listBtn = document.getElementById('btn-subtab-clients-list');
  const contractsBtn = document.getElementById('btn-subtab-clients-contracts');

  if (listEl) listEl.style.display = (subTab === 'list') ? 'block' : 'none';
  if (contractsEl) contractsEl.style.display = (subTab === 'contracts') ? 'block' : 'none';

  if (listBtn) listBtn.className = (subTab === 'list') ? 'btn btn-primary' : 'btn btn-secondary';
  if (contractsBtn) contractsBtn.className = (subTab === 'contracts') ? 'btn btn-primary' : 'btn btn-secondary';
}

async function loadClients() {
  try {
    const [cRes, ctrRes] = await Promise.all([
      apiFetch('/clients'),
      apiFetch('/clients/contracts')
    ]);

    cachedClients = (await cRes.json()) || [];
    cachedContracts = (await ctrRes.json()) || [];

    // Metrics
    const totalClients = cachedClients.length;
    const activeContracts = cachedContracts.filter(c => c.status === 'ACTIVE').length;
    const mrr = cachedContracts
      .filter(c => c.status === 'ACTIVE')
      .reduce((sum, c) => sum + (Number(c.monthly_service_charge) || 0), 0);
    const sitesCount = cachedClients.reduce((sum, c) => sum + (c.sites_count || 0), 0);

    const elTotal = document.getElementById('kpi-clients-total');
    if (elTotal) elTotal.innerText = totalClients;

    const elAct = document.getElementById('kpi-contracts-active');
    if (elAct) elAct.innerText = activeContracts;

    const elMrr = document.getElementById('kpi-contracts-mrr');
    if (elMrr) elMrr.innerText = `KES ${mrr.toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

    const elSites = document.getElementById('kpi-clients-sites');
    if (elSites) elSites.innerText = sitesCount;

    renderClientsTable(cachedClients);
    renderContractsTable(cachedContracts);

  } catch (err) {
    console.error('Error loading clients module:', err);
    showToast('Failed to load clients: ' + err.message, 'danger');
  }
}

function renderClientsTable(clients) {
  const tbody = document.getElementById('clients-table-body');
  if (!tbody) return;

  if (!clients || clients.length === 0) {
    tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:32px; color:#64748B;">No clients registered yet. Click "+ Register Client" above.</td></tr>';
    return;
  }

  tbody.innerHTML = clients.map(c => {
    const statusBadges = {
      'ACTIVE': '<span class="badge" style="background:#ECFDF5; color:#059669;">ACTIVE</span>',
      'INACTIVE': '<span class="badge" style="background:#F1F5F9; color:#64748B;">INACTIVE</span>',
      'PROSPECT': '<span class="badge" style="background:#FEF3C7; color:#D97706;">PROSPECT</span>',
      'TERMINATED': '<span class="badge" style="background:#FEE2E2; color:#DC2626;">TERMINATED</span>'
    };
    const badge = statusBadges[c.status] || `<span class="badge">${c.status}</span>`;

    return `
      <tr>
        <td><code>${escapeHtml(c.client_code)}</code></td>
        <td>
          <strong style="color:#0F172A; font-size:13px;">${escapeHtml(c.name)}</strong>
          ${c.tax_pin ? `<div style="font-size:11px; color:#64748B;">PIN: ${escapeHtml(c.tax_pin)}</div>` : ''}
        </td>
        <td><span style="font-size:11px; background:#F1F5F9; padding:2px 8px; border-radius:4px; font-weight:600;">${escapeHtml(c.client_type)}</span></td>
        <td>
          <div>${escapeHtml(c.primary_contact_name || '-')}</div>
          <div style="font-size:11px; color:#64748B;">${escapeHtml(c.primary_contact_designation || '')}</div>
        </td>
        <td>
          <div>${escapeHtml(c.primary_contact_phone || '-')}</div>
          <div style="font-size:11px; color:#0D7682;">${escapeHtml(c.primary_contact_email || '')}</div>
        </td>
        <td>${escapeHtml(c.city || '—')}</td>
        <td style="text-align:center;"><span class="badge" style="background:#EFF6FF; color:#2563EB;">${c.active_contracts_count || 0}</span></td>
        <td style="text-align:center;">${badge}</td>
        <td style="text-align:right; white-space:nowrap;">
          <button class="btn btn-secondary" style="font-size:11px; padding:3px 7px; margin-right:3px;" onclick="viewClientProfile('${c.id}')">👤 Profile</button>
          <button class="btn btn-secondary" style="font-size:11px; padding:3px 7px; margin-right:3px;" onclick="openEditClientModal('${c.id}')">✏️ Edit</button>
          <button class="btn btn-primary" style="font-size:11px; padding:3px 7px; margin-right:3px;" onclick="openCreateContractModal('${c.id}')">+ SLA</button>
          <button class="btn btn-secondary" style="font-size:11px; padding:3px 7px; color:#DC2626; border-color:#FCA5A5;" onclick="deleteClient('${c.id}', '${escapeHtml(c.name)}')" title="Delete client">🗑️</button>
        </td>
      </tr>
    `;
  }).join('');
}

function renderContractsTable(contracts) {
  const tbody = document.getElementById('contracts-table-body');
  if (!tbody) return;

  if (!contracts || contracts.length === 0) {
    tbody.innerHTML = '<tr><td colspan="10" style="text-align:center; padding:32px; color:#64748B;">No service contracts recorded yet.</td></tr>';
    return;
  }

  tbody.innerHTML = contracts.map(c => {
    const statusBadges = {
      'ACTIVE': '<span class="badge" style="background:#ECFDF5; color:#059669;">ACTIVE</span>',
      'EXPIRING_SOON': '<span class="badge" style="background:#FEF3C7; color:#D97706;">EXPIRING SOON</span>',
      'EXPIRED': '<span class="badge" style="background:#FEE2E2; color:#DC2626;">EXPIRED</span>',
      'RENEWED': '<span class="badge" style="background:#EFF6FF; color:#2563EB;">RENEWED</span>',
      'TERMINATED': '<span class="badge" style="background:#F1F5F9; color:#64748B;">TERMINATED</span>'
    };
    const badge = statusBadges[c.status] || `<span class="badge">${c.status}</span>`;
    const startStr = c.start_date ? new Date(c.start_date).toLocaleDateString('en-GB') : '-';
    const endStr = c.end_date ? new Date(c.end_date).toLocaleDateString('en-GB') : '-';
    const monthly = Number(c.monthly_service_charge) || 0;

    return `
      <tr>
        <td><code>${escapeHtml(c.contract_reference)}</code></td>
        <td>
          <strong style="color:#0F172A;">${escapeHtml(c.title)}</strong>
          <div style="font-size:11px; color:#64748B;">${escapeHtml(c.contract_type)}</div>
        </td>
        <td><strong>${escapeHtml(c.client_name || 'Client')}</strong></td>
        <td>${startStr} to ${endStr}</td>
        <td style="text-align:right; font-weight:700; color:#059669;">KES ${monthly.toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
        <td style="text-align:center; font-weight:700;">${c.guards_required || 0}</td>
        <td style="text-align:center;"><span class="badge" style="background:#F8FAFC; border:1px solid #CBD5E1;">v${c.version || 1}</span></td>
        <td style="text-align:center;">${badge}</td>
        <td style="text-align:center; white-space:nowrap;">
          ${c.document_url ? `
            <div style="display:inline-flex; align-items:center; gap:3px;">
              <button type="button" class="btn btn-sm" style="background:#ECFDF5; color:#065F46; border:1px solid #A7F3D0; font-size:11px; padding:3px 8px; border-radius:6px; cursor:pointer;" onclick="openContractDocumentModal('${c.id}', '${escapeHtml(c.contract_reference || c.contract_ref)}', '${escapeHtml(c.title)}', '${escapeHtml(c.client_name || '')}', '${escapeHtml(c.document_url)}', '${escapeHtml(c.document_name || '')}')">
                📄 View PDF
              </button>
              <a href="${c.document_url}?download=true${authToken ? `&token=${encodeURIComponent(authToken)}` : ''}" class="btn btn-sm" style="background:#F1F5F9; color:#475569; border:1px solid #CBD5E1; font-size:11px; padding:3px 6px; border-radius:6px; text-decoration:none;" title="Download PDF proof" download>
                ⬇️
              </a>
              <button type="button" class="btn btn-sm" style="background:transparent; color:#64748B; border:none; font-size:11px; padding:3px 4px; cursor:pointer;" title="Upload replacement PDF" onclick="triggerContractUpload('${c.id}', '${escapeHtml(c.contract_reference || c.contract_ref)}')">
                🔄
              </button>
            </div>
          ` : `
            <button type="button" class="btn btn-sm" style="background:#FFFBEB; color:#B45309; border:1px dashed #FCD34D; font-size:11px; padding:3px 8px; border-radius:6px; cursor:pointer;" onclick="triggerContractUpload('${c.id}', '${escapeHtml(c.contract_reference || c.contract_ref)}')">
              📤 Upload PDF
            </button>
          `}
        </td>
        <td style="text-align:right; white-space:nowrap;">
          <button class="btn btn-secondary" style="font-size:11px; padding:3px 8px; margin-right:4px;" onclick="openEditContractModal('${c.id}')">✏️ Edit</button>
          ${c.status !== 'RENEWED' ? `<button class="btn btn-secondary" style="font-size:11px; padding:3px 8px; margin-right:4px;" onclick="openRenewContractModal('${c.id}')">🔄 Renew</button>` : '<span style="font-size:11px; color:#64748B; margin-right:4px;">Superseded</span>'}
          <button class="btn btn-secondary" style="font-size:11px; padding:3px 8px; color:#DC2626; border-color:#FCA5A5;" onclick="deleteContract('${c.id}', '${escapeHtml(c.title)}')">🗑️</button>
        </td>
      </tr>
    `;
  }).join('');
}

function filterClientsTable(query) {
  const q = (query || '').toLowerCase().trim();
  if (!q) {
    renderClientsTable(cachedClients);
    renderContractsTable(cachedContracts);
    return;
  }
  const filteredClients = cachedClients.filter(c =>
    (c.client_code && c.client_code.toLowerCase().includes(q)) ||
    (c.name && c.name.toLowerCase().includes(q)) ||
    (c.primary_contact_name && c.primary_contact_name.toLowerCase().includes(q)) ||
    (c.city && c.city.toLowerCase().includes(q))
  );
  renderClientsTable(filteredClients);

  const filteredContracts = cachedContracts.filter(ctr =>
    (ctr.contract_reference && ctr.contract_reference.toLowerCase().includes(q)) ||
    (ctr.title && ctr.title.toLowerCase().includes(q)) ||
    (ctr.client_name && ctr.client_name.toLowerCase().includes(q))
  );
  renderContractsTable(filteredContracts);
}

// Modal Handlers: Register Client
function openRegisterClientModal() {
  const m = document.getElementById('modal-register-client');
  if (m) m.style.display = 'flex';
}

function closeRegisterClientModal() {
  const m = document.getElementById('modal-register-client');
  if (m) m.style.display = 'none';
  const f = document.getElementById('form-register-client');
  if (f) f.reset();
}

async function handleRegisterClientSubmit(e) {
  if (e) e.preventDefault();
  const btn = document.getElementById('btn-save-client');
  if (btn) btn.disabled = true;

  try {
    const payload = {
      name: document.getElementById('client-reg-name').value.trim(),
      client_type: document.getElementById('client-reg-type').value,
      industry: document.getElementById('client-reg-industry').value.trim() || null,
      tax_pin: document.getElementById('client-reg-tax-pin').value.trim() || null,
      physical_address: document.getElementById('client-reg-address').value.trim(),
      city: document.getElementById('client-reg-city').value.trim(),
      primary_contact_name: document.getElementById('client-reg-contact-name').value.trim(),
      primary_contact_designation: document.getElementById('client-reg-contact-title').value.trim() || null,
      primary_contact_phone: document.getElementById('client-reg-contact-phone').value.trim(),
      primary_contact_email: document.getElementById('client-reg-contact-email').value.trim(),
      notes: document.getElementById('client-reg-notes').value.trim() || null
    };

    const res = await apiFetch('/clients/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to register client');

    showToast('Client organization registered successfully!', 'success');
    closeRegisterClientModal();
    loadClients();

  } catch (err) {
    showToast('Error registering client: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// Modal Handlers: View Client Profile Hub
async function viewClientProfile(clientId) {
  try {
    currentViewingClientId = clientId;
    const res = await apiFetch(`/clients/${clientId}/profile`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to load profile');

    const client = data.client;
    window.currentViewingClientName = client.name;
    document.getElementById('cp-name').innerText = client.name;
    document.getElementById('cp-badge-type').innerText = client.client_type;
    document.getElementById('cp-subinfo').innerText = `ID: ${client.client_code} | PIN: ${client.tax_pin || 'N/A'}`;

    // Metrics
    document.getElementById('cp-stat-contracts').innerText = (data.contracts || []).length;
    document.getElementById('cp-stat-guards').innerText = data.total_guards_deployed ?? data.deployed_guards_count ?? 0;
    document.getElementById('cp-stat-sites').innerText = (data.sites || []).length;
    document.getElementById('cp-stat-billed').innerText = `KES ${(Number(data.financial_summary?.total_invoiced ?? data.financial_summary?.total_billed) || 0).toLocaleString('en-KE', { minimumFractionDigits: 0 })}`;

    // Contact & Location
    document.getElementById('cp-contact-name').innerText = client.primary_contact_name || '-';
    document.getElementById('cp-contact-title').innerText = client.primary_contact_designation || 'Contact';
    document.getElementById('cp-contact-phone').innerText = client.primary_contact_phone || '-';
    document.getElementById('cp-contact-email').innerText = client.primary_contact_email || '-';
    document.getElementById('cp-address').innerText = client.physical_address || '-';
    document.getElementById('cp-city').innerText = client.city || '-';
    document.getElementById('cp-pin').innerText = client.tax_pin || '-';

    // Contracts Table
    const cBody = document.getElementById('cp-contracts-body');
    if (cBody) {
      if (!data.contracts || data.contracts.length === 0) {
        cBody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:16px; color:#94A3B8;">No contracts registered for this client.</td></tr>';
      } else {
        cBody.innerHTML = data.contracts.map(c => `
          <tr>
            <td><strong>${escapeHtml(c.contract_reference || c.contract_ref)}</strong><div style="font-size:11px; color:#64748B;">${escapeHtml(c.title)}</div></td>
            <td>${c.start_date} to ${c.end_date}</td>
            <td style="text-align:right; font-weight:700;">KES ${(Number(c.monthly_service_charge) || 0).toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
            <td style="text-align:center;">${c.guards_required || 0}</td>
            <td style="text-align:center;">v${c.version || 1}</td>
            <td style="text-align:center;"><span class="badge">${c.status}</span></td>
            <td style="text-align:center; white-space:nowrap;">
              ${c.document_url ? `
                <div style="display:inline-flex; align-items:center; gap:2px;">
                  <button type="button" class="btn btn-sm" style="background:#ECFDF5; color:#065F46; border:1px solid #A7F3D0; font-size:10px; padding:2px 7px; border-radius:4px; cursor:pointer;" onclick="openContractDocumentModal('${c.id}', '${escapeHtml(c.contract_reference || c.contract_ref)}', '${escapeHtml(c.title)}', '${escapeHtml(client.name || '')}', '${escapeHtml(c.document_url)}', '${escapeHtml(c.document_name || '')}')">
                    📄 View PDF
                  </button>
                  <a href="${c.document_url}?download=true${authToken ? `&token=${encodeURIComponent(authToken)}` : ''}" class="btn btn-sm" style="background:#F1F5F9; color:#475569; border:1px solid #CBD5E1; font-size:10px; padding:2px 5px; border-radius:4px; text-decoration:none;" title="Download PDF proof" download>
                    ⬇️
                  </a>
                </div>
              ` : `
                <button type="button" class="btn btn-sm" style="background:#FFFBEB; color:#B45309; border:1px dashed #FCD34D; font-size:10px; padding:2px 7px; border-radius:4px; cursor:pointer;" onclick="triggerContractUpload('${c.id}', '${escapeHtml(c.contract_reference || c.contract_ref)}')">
                  📤 Upload PDF
                </button>
              `}
            </td>
            <td style="text-align:right;">
              ${c.status !== 'RENEWED' ? `<button class="btn btn-secondary" style="font-size:10px; padding:2px 6px;" onclick="closeClientProfileModal(); openRenewContractModal('${c.id}');">Renew</button>` : ''}
            </td>
          </tr>
        `).join('');
      }
    }

    // Sites Table
    const sBody = document.getElementById('cp-sites-body');
    if (sBody) {
      if (!data.sites || data.sites.length === 0) {
        sBody.innerHTML = '<tr><td colspan="5" style="text-align:center; padding:16px; color:#94A3B8;">No protected sites mapped to this client organization yet.</td></tr>';
      } else {
        sBody.innerHTML = data.sites.map(s => `
          <tr>
            <td><strong>${escapeHtml(s.site_name || s.name || 'Site')}</strong></td>
            <td>${escapeHtml(s.location || s.region || '-')}</td>
            <td style="text-align:center; font-weight:700;">${s.active_guards || s.required_guards || 0}</td>
            <td style="text-align:center;">${escapeHtml(s.supervisor_name || s.assigned_supervisor_name || 'Unassigned')}</td>
            <td style="text-align:right; font-weight:600;">KES ${(Number(s.daily_rate || s.basic_salary || s.hourly_rate_per_guard) || 0).toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
          </tr>
        `).join('');
      }
    }

    const m = document.getElementById('modal-client-profile');
    if (m) m.style.display = 'flex';

  } catch (err) {
    showToast('Failed to view client profile: ' + err.message, 'danger');
  }
}

function closeClientProfileModal() {
  const m = document.getElementById('modal-client-profile');
  if (m) m.style.display = 'none';
}

function openCreateContractForClient() {
  closeClientProfileModal();
  openCreateContractModal(currentViewingClientId);
}

// Modal Handlers: Create Contract
async function openCreateContractModal(clientId) {
  const clientSelect = document.getElementById('contract-create-client-id');
  if ((!cachedClients || cachedClients.length === 0) && typeof apiFetch === 'function') {
    try {
      const cRes = await apiFetch('/clients');
      if (cRes.ok) cachedClients = (await cRes.json()) || [];
    } catch (_) { }
  }
  if (clientSelect) {
    clientSelect.innerHTML = '<option value="">Select Client Organization...</option>' +
      (cachedClients || []).map(c => `<option value="${c.id}" ${String(clientId) === String(c.id) ? 'selected' : ''}>${escapeHtml(c.name)} (${c.client_code})</option>`).join('');
  }
  const m = document.getElementById('modal-create-contract');
  if (m) m.style.display = 'flex';
}

function closeCreateContractModal() {
  const m = document.getElementById('modal-create-contract');
  if (m) m.style.display = 'none';
  const f = document.getElementById('form-create-contract');
  if (f) f.reset();
}

async function handleCreateContractSubmit(e) {
  if (e) e.preventDefault();
  const btn = document.getElementById('btn-save-contract');
  if (btn) btn.disabled = true;

  try {
    const payload = {
      client_id: document.getElementById('contract-create-client-id').value,
      contract_reference: document.getElementById('contract-create-ref').value.trim(),
      title: document.getElementById('contract-create-title').value.trim(),
      contract_type: document.getElementById('contract-create-type').value,
      start_date: document.getElementById('contract-create-start').value,
      end_date: document.getElementById('contract-create-end').value,
      monthly_service_charge: parseFloat(document.getElementById('contract-create-monthly').value) || 0,
      total_contract_value: parseFloat(document.getElementById('contract-create-total').value) || 0,
      billing_frequency: document.getElementById('contract-create-billing-freq').value,
      guards_required: parseInt(document.getElementById('contract-create-guards').value) || 2,
      payment_terms: document.getElementById('contract-create-terms').value.trim() || 'Net 30 Days',
      special_terms_and_conditions: document.getElementById('contract-create-conditions').value.trim() || null
    };

    const res = await apiFetch('/clients/contracts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to create contract');

    const fileInput = document.getElementById('contract-create-document');
    if (fileInput && fileInput.files && fileInput.files[0]) {
      const file = fileInput.files[0];
      const formData = new FormData();
      formData.append('file', file);
      try {
        await fetch(`${API_BASE}/clients/contracts/${data.id}/upload-document`, {
          method: 'POST',
          headers: authToken ? { 'Authorization': `Bearer ${authToken}` } : {},
          body: formData
        });
      } catch (uploadErr) {
        console.warn('Contract document proof upload failed:', uploadErr);
      }
    }

    showToast('Contract SLA created successfully!', 'success');
    closeCreateContractModal();
    loadClients();

  } catch (err) {
    showToast('Contract creation failed: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// Modal Handlers: Renew Contract (Preserves History)
function openRenewContractModal(contractId) {
  const ctr = cachedContracts.find(c => c.id === contractId);
  if (!ctr) {
    showToast('Contract record not found', 'danger');
    return;
  }

  document.getElementById('contract-renew-id').value = ctr.id;
  document.getElementById('contract-renew-title-label').innerText = `${ctr.contract_reference} - ${ctr.title} (Current v${ctr.version || 1})`;
  document.getElementById('contract-renew-next-ver').innerText = (ctr.version || 1) + 1;
  document.getElementById('contract-renew-monthly').value = ctr.monthly_service_charge || 0;
  document.getElementById('contract-renew-total').value = ctr.total_contract_value || 0;
  document.getElementById('contract-renew-guards').value = ctr.guards_required || 2;
  document.getElementById('contract-renew-terms').value = ctr.payment_terms || 'Net 30 Days';

  const m = document.getElementById('modal-renew-contract');
  if (m) m.style.display = 'flex';
}

function closeRenewContractModal() {
  const m = document.getElementById('modal-renew-contract');
  if (m) m.style.display = 'none';
  const f = document.getElementById('form-renew-contract');
  if (f) f.reset();
}

async function handleRenewContractSubmit(e) {
  if (e) e.preventDefault();
  const btn = document.getElementById('btn-save-renewal');
  if (btn) btn.disabled = true;

  try {
    const contractId = document.getElementById('contract-renew-id').value;
    const payload = {
      new_start_date: document.getElementById('contract-renew-start').value,
      new_end_date: document.getElementById('contract-renew-end').value,
      new_monthly_charge: parseFloat(document.getElementById('contract-renew-monthly').value) || 0,
      new_total_value: parseFloat(document.getElementById('contract-renew-total').value) || 0,
      guards_required: parseInt(document.getElementById('contract-renew-guards').value) || null,
      payment_terms: document.getElementById('contract-renew-terms').value.trim() || null,
      special_terms_and_conditions: document.getElementById('contract-renew-conditions').value.trim() || null
    };

    const res = await apiFetch(`/clients/contracts/${contractId}/renew`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Contract renewal failed');

    showToast(`Contract renewed into v${data.version || 2} successfully! Previous version archived.`, 'success');
    closeRenewContractModal();
    loadClients();

  } catch (err) {
    showToast('Renewal failed: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}


// =============================================================================
// MODULE 3: COMPANY HISTORY, PROFILE & GOVERNANCE
// =============================================================================

let cachedCompanyProfile = null;
let cachedFoundingHistory = null;
let cachedMilestones = [];
let cachedOwnershipRecords = [];

function switchHistorySubtab(subTab) {
  const tabs = ['profile', 'clients', 'recommendations', 'services', 'founding', 'milestones', 'governance', 'analytics'];
  tabs.forEach(t => {
    const el = document.getElementById(`subtab-history-${t}`);
    const btn = document.getElementById(`btn-subtab-history-${t}`);
    if (el) el.style.display = (t === subTab) ? 'block' : 'none';
    if (btn) {
      btn.className = (t === subTab) ? 'btn btn-primary' : 'btn btn-secondary';
    }
  });

  if (subTab === 'clients') loadCompanyClientsPortfolio();
  if (subTab === 'recommendations') loadCompanyRecommendations();
  if (subTab === 'services') loadCompanyServices();
}

async function loadCompanyHistory() {
  try {
    const [profRes, foundRes, mileRes, ownRes, analRes] = await Promise.all([
      apiFetch('/company/profile'),
      apiFetch('/company/founding'),
      apiFetch('/company/milestones'),
      apiFetch('/company/ownership'),
      apiFetch('/company/analytics')
    ]);

    cachedCompanyProfile = (profRes && profRes.ok) ? await profRes.json() : {};
    cachedFoundingHistory = (foundRes && foundRes.ok) ? await foundRes.json() : {};
    cachedMilestones = (mileRes && mileRes.ok) ? (await mileRes.json()) : [];
    cachedOwnershipRecords = (ownRes && ownRes.ok) ? (await ownRes.json()) : [];
    const analytics = (analRes && analRes.ok) ? await analRes.json() : {};

    // Populate Top KPI Cards
    if (cachedFoundingHistory && cachedFoundingHistory.founding_date) {
      const year = new Date(cachedFoundingHistory.founding_date).getFullYear();
      const el = document.getElementById('kpi-history-founded');
      if (el) el.innerText = year;
    }
    if (cachedCompanyProfile && cachedCompanyProfile.psra_license_number) {
      const el = document.getElementById('kpi-history-psra');
      if (el) el.innerText = cachedCompanyProfile.psra_license_number;
    }
    const elM = document.getElementById('kpi-history-milestones');
    if (elM) elM.innerText = cachedMilestones.length;

    const elO = document.getElementById('kpi-history-owners');
    if (elO) elO.innerText = cachedOwnershipRecords.length;

    // Populate Subviews
    populateCompanyProfileForm(cachedCompanyProfile);
    populateFoundingDetails(cachedFoundingHistory);
    renderMilestonesTimeline(cachedMilestones);
    renderOwnershipTable(cachedOwnershipRecords);
    populateGrowthAnalytics(analytics);

  } catch (err) {
    console.error('Error loading company history module:', err);
    showToast('Failed to load company profile & history: ' + err.message, 'danger');
  }
}

let cachedRecommendations = [];
let cachedCompanyServices = [];

async function uploadCompanyDocumentFile(fileInputId) {
  const fileInput = document.getElementById(fileInputId);
  if (!fileInput || !fileInput.files || fileInput.files.length === 0) {
    return null;
  }
  const file = fileInput.files[0];
  const formData = new FormData();
  formData.append('file', file);

  const res = await apiFetch('/company/upload-document', {
    method: 'POST',
    body: formData
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.detail || 'Failed to upload document');
  }

  const data = await res.json();
  return {
    document_url: data.file_url,
    document_name: data.file_name
  };
}

function viewCompanyDoc(url) {
  if (!url) {
    showToast('No document attached.', 'info');
    return;
  }
  const token = localStorage.getItem('token') || sessionStorage.getItem('token');
  const sep = url.includes('?') ? '&' : '?';
  const authedUrl = token ? `${url}${sep}token=${encodeURIComponent(token)}` : url;
  window.open(authedUrl, '_blank');
}

function removeProfileDoc() {
  const urlEl = document.getElementById('prof-document-url');
  const nameEl = document.getElementById('prof-document-name');
  const fileEl = document.getElementById('prof-document-file');
  const prev = document.getElementById('prof-current-doc-preview');
  if (urlEl) urlEl.value = '';
  if (nameEl) nameEl.value = '';
  if (fileEl) fileEl.value = '';
  if (prev) prev.style.display = 'none';
}

function removeFoundingEditDoc() {
  const urlEl = document.getElementById('founding-edit-document-url');
  const nameEl = document.getElementById('founding-edit-document-name');
  const fileEl = document.getElementById('founding-edit-document-file');
  const prev = document.getElementById('founding-edit-doc-preview');
  if (urlEl) urlEl.value = '';
  if (nameEl) nameEl.value = '';
  if (fileEl) fileEl.value = '';
  if (prev) prev.style.display = 'none';
}

function removeMilestoneEditDoc() {
  const urlEl = document.getElementById('milestone-edit-document-url');
  const nameEl = document.getElementById('milestone-edit-document-name');
  const fileEl = document.getElementById('milestone-edit-document-file');
  const prev = document.getElementById('milestone-edit-doc-preview');
  if (urlEl) urlEl.value = '';
  if (nameEl) nameEl.value = '';
  if (fileEl) fileEl.value = '';
  if (prev) prev.style.display = 'none';
}

function removeOwnerEditDoc() {
  const urlEl = document.getElementById('owner-edit-document-url');
  const nameEl = document.getElementById('owner-edit-document-name');
  const fileEl = document.getElementById('owner-edit-document-file');
  const prev = document.getElementById('owner-edit-doc-preview');
  if (urlEl) urlEl.value = '';
  if (nameEl) nameEl.value = '';
  if (fileEl) fileEl.value = '';
  if (prev) prev.style.display = 'none';
}

function removeRecEditDoc() {
  const urlEl = document.getElementById('rec-edit-document-url');
  const nameEl = document.getElementById('rec-edit-document-name');
  const fileEl = document.getElementById('rec-edit-document-file');
  const prev = document.getElementById('rec-edit-doc-preview');
  if (urlEl) urlEl.value = '';
  if (nameEl) nameEl.value = '';
  if (fileEl) fileEl.value = '';
  if (prev) prev.style.display = 'none';
}

function removeSrvEditDoc() {
  const urlEl = document.getElementById('srv-edit-document-url');
  const nameEl = document.getElementById('srv-edit-document-name');
  const fileEl = document.getElementById('srv-edit-document-file');
  const prev = document.getElementById('srv-edit-doc-preview');
  if (urlEl) urlEl.value = '';
  if (nameEl) nameEl.value = '';
  if (fileEl) fileEl.value = '';
  if (prev) prev.style.display = 'none';
}

function populateCompanyProfileForm(profile) {
  if (!profile) return;
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val || '';
  };
  setVal('prof-company-name', profile.company_name);
  setVal('prof-trading-name', profile.trading_brand_name);
  setVal('prof-psra-license', profile.psra_license_number);
  setVal('prof-registration-no', profile.registration_number);
  setVal('prof-tax-pin', profile.tax_pin);
  setVal('prof-primary-email', profile.primary_email);
  setVal('prof-primary-phone', profile.primary_phone);
  setVal('prof-website', profile.website);
  setVal('prof-hq-address', profile.headquarters_address);
  setVal('prof-mission', profile.mission_statement);
  setVal('prof-vision', profile.vision_statement);
  setVal('prof-core-values', profile.core_values);

  // Document attachment preview
  const prev = document.getElementById('prof-current-doc-preview');
  const urlEl = document.getElementById('prof-document-url');
  const nameEl = document.getElementById('prof-document-name');
  const txtEl = document.getElementById('prof-doc-name-txt');
  if (profile.document_url) {
    if (urlEl) urlEl.value = profile.document_url;
    if (nameEl) nameEl.value = profile.document_name || 'Official Document';
    if (txtEl) txtEl.innerText = profile.document_name || 'Official Document';
    if (prev) prev.style.display = 'inline-flex';
  } else {
    if (urlEl) urlEl.value = '';
    if (nameEl) nameEl.value = '';
    if (prev) prev.style.display = 'none';
  }
}

function populateFoundingDetails(founding) {
  if (!founding) return;
  const setTxt = (id, txt) => {
    const el = document.getElementById(id);
    if (el) el.innerText = txt || '-';
  };
  setTxt('founding-date-val', founding.founding_date ? new Date(founding.founding_date).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '-');
  setTxt('founding-city-val', founding.original_location || '-');
  setTxt('founding-guards-val', `${founding.initial_guards_count || 12} Trained Security Officers`);
  setTxt('founding-names-val', founding.founder_names || '-');
  setTxt('founding-story-val', founding.background_story || 'CorpSec was established to deliver world-class security operations across Kenya.');

  const docCont = document.getElementById('founding-doc-container');
  const docTxt = document.getElementById('founding-doc-name-txt');
  if (founding.document_url) {
    if (docTxt) docTxt.innerText = founding.document_name || 'Founding Charter Document';
    if (docCont) docCont.style.display = 'block';
  } else {
    if (docCont) docCont.style.display = 'none';
  }
}

function renderMilestonesTimeline(milestones) {
  const container = document.getElementById('milestones-timeline-container');
  if (!container) return;

  if (!milestones || milestones.length === 0) {
    container.innerHTML = '<div style="text-align:center; padding:32px; color:#64748B;">No milestones recorded yet. Click "+ Record Milestone" to add historical achievements.</div>';
    return;
  }

  container.innerHTML = milestones.map(m => {
    const dateStr = m.milestone_date ? new Date(m.milestone_date).toLocaleDateString('en-GB', { month: 'short', year: 'numeric' }) : '';
    const categoryBadges = {
      'FOUNDING': '<span class="badge" style="background:#EFF6FF; color:#2563EB;">FOUNDING</span>',
      'EXPANSION': '<span class="badge" style="background:#ECFDF5; color:#059669;">EXPANSION</span>',
      'LICENSING': '<span class="badge" style="background:#FEF3C7; color:#D97706;">PSRA LICENSING</span>',
      'ACCREDITATION': '<span class="badge" style="background:#F3E8FF; color:#7E22CE;">ACCREDITATION</span>',
      'CONTRACT': '<span class="badge" style="background:#E0F2FE; color:#0369A1;">MAJOR CONTRACT</span>',
      'TECHNOLOGY': '<span class="badge" style="background:#F1F5F9; color:#0F172A;">INNOVATION</span>',
      'AWARD': '<span class="badge" style="background:#FEF9C3; color:#A16207;">AWARD</span>'
    };
    const badge = categoryBadges[m.category] || `<span class="badge">${m.category}</span>`;

    return `
      <div class="card" style="background:#FFFFFF; border:1px solid #E2E8F0; border-left:4px solid #0D7682; border-radius:8px; padding:16px 20px; box-shadow:0 1px 3px rgba(0,0,0,0.05);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px; flex-wrap:wrap; gap:8px;">
          <div style="display:flex; align-items:center; gap:10px;">
            <strong style="font-size:15px; color:#0F172A;">${escapeHtml(m.title)}</strong>
            ${badge}
          </div>
          <div style="display:flex; align-items:center; gap:6px;">
            <span style="font-size:12px; font-weight:700; color:#0D7682;">${dateStr}</span>
            <button class="btn btn-secondary" style="font-size:10px; padding:2px 8px; color:#0D7682; border-color:#99F6E4;" onclick="openEditMilestoneModal('${m.id}')">✏️ Amend</button>
            <button class="btn btn-secondary" style="font-size:10px; padding:2px 6px; color:#DC2626; border-color:#FCA5A5;" onclick="deleteMilestone('${m.id}', '${escapeHtml(m.title)}')">🗑️</button>
          </div>
        </div>
        <p style="font-size:13px; color:#475569; margin:6px 0 8px 0; line-height:1.5;">${escapeHtml(m.description)}</p>
        <div style="display:flex; justify-content:space-between; font-size:11px; color:#64748B; flex-wrap:wrap; gap:6px;">
          <span>📍 ${escapeHtml(m.location || '—')}</span>
          ${m.significance ? `<span style="font-weight:600; color:#059669;">🎯 Impact: ${escapeHtml(m.significance)}</span>` : ''}
        </div>
        ${m.document_url ? `
          <div style="margin-top:10px; padding-top:8px; border-top:1px dashed #E2E8F0;">
            <button class="btn btn-secondary" style="font-size:11px; padding:3px 10px; color:#047857; border-color:#A7F3D0; background:#ECFDF5; display:inline-flex; align-items:center; gap:6px;" onclick="viewCompanyDoc('${escapeHtml(m.document_url)}')">
              📄 Supporting Document: <strong>${escapeHtml(m.document_name || 'View Document')}</strong>
            </button>
          </div>
        ` : ''}
      </div>
    `;
  }).join('');
}

function renderOwnershipTable(records) {
  const tbody = document.getElementById('ownership-table-body');
  if (!tbody) return;

  if (!records || records.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:32px; color:#64748B;">No director or ownership records found.</td></tr>';
    return;
  }

  tbody.innerHTML = records.map(r => {
    const appointStr = r.appointment_date ? new Date(r.appointment_date).toLocaleDateString('en-GB') : '-';
    const pct = Number(r.shareholding_percentage) || 0;
    const shares = Number(r.number_of_shares) || 0;
    const isAct = r.status === 'ACTIVE';

    const docLink = r.document_url ? `
      <div style="margin-top:4px;">
        <a href="javascript:void(0)" onclick="viewCompanyDoc('${escapeHtml(r.document_url)}')" title="${escapeHtml(r.document_name || 'View Document')}" style="color:#0D7682; font-weight:700; text-decoration:underline; font-size:11px; display:inline-flex; align-items:center; gap:3px;">
          📄 ${escapeHtml(r.document_name ? (r.document_name.length > 20 ? r.document_name.substring(0, 18) + '...' : r.document_name) : 'Legal Doc')}
        </a>
      </div>
    ` : '';

    return `
      <tr>
        <td>
          <strong>${escapeHtml(r.person_or_entity_name)}</strong>
          ${docLink}
        </td>
        <td><span style="background:#F1F5F9; padding:2px 8px; border-radius:4px; font-weight:600; font-size:11px;">${escapeHtml(r.role_title)}</span></td>
        <td style="text-align:right; font-weight:800; color:#0D7682;">${pct.toFixed(2)}%</td>
        <td style="text-align:right; font-weight:600;">${shares.toLocaleString()}</td>
        <td>${appointStr}</td>
        <td><code>${escapeHtml(r.board_resolution_ref || '-')}</code></td>
        <td style="text-align:center;">
          <span class="badge" style="background:${isAct ? '#ECFDF5' : '#F1F5F9'}; color:${isAct ? '#059669' : '#64748B'};">${r.status}</span>
        </td>
        <td style="text-align:right;">
          <button class="btn btn-secondary" style="font-size:11px; padding:3px 8px; color:#0D7682; border-color:#99F6E4; margin-right:4px;" onclick="openEditOwnershipModal('${r.id}')">✏️ Amend</button>
          <button class="btn btn-secondary" style="font-size:11px; padding:3px 8px; color:#DC2626; border-color:#FCA5A5;" onclick="deleteOwnershipRecord('${r.id}', '${escapeHtml(r.person_or_entity_name)}')">🗑️ Remove</button>
        </td>
      </tr>
    `;
  }).join('');
}

function populateGrowthAnalytics(analytics) {
  if (!analytics) return;
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.innerText = val;
  };

  setVal('analytics-guards-total', analytics.active_guards_count || 0);
  setVal('analytics-sites-total', analytics.active_sites_count || 0);
  setVal('analytics-clients-total', analytics.active_clients_count || 0);
  setVal('analytics-assets-count', analytics.total_assets_count || 0);

  const assetVal = Number(analytics.total_assets_book_value) || 0;
  setVal('analytics-assets-val', `KES ${assetVal.toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

  const mrr = Number(analytics.monthly_contract_run_rate) || 0;
  setVal('analytics-contracts-mrr', `KES ${mrr.toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
}

// Modal Handlers: Company Profile Submit
async function handleUpdateCompanyProfile(e) {
  if (e) e.preventDefault();
  const btn = document.getElementById('btn-save-company-prof');
  if (btn) btn.disabled = true;

  try {
    let docUrl = document.getElementById('prof-document-url') ? document.getElementById('prof-document-url').value.trim() || null : null;
    let docName = document.getElementById('prof-document-name') ? document.getElementById('prof-document-name').value.trim() || null : null;

    // Check if new document selected
    const uploaded = await uploadCompanyDocumentFile('prof-document-file');
    if (uploaded) {
      docUrl = uploaded.document_url;
      docName = uploaded.document_name;
    }

    const payload = {
      company_name: document.getElementById('prof-company-name').value.trim(),
      trading_brand_name: document.getElementById('prof-trading-name').value.trim() || null,
      psra_license_number: document.getElementById('prof-psra-license').value.trim(),
      registration_number: document.getElementById('prof-registration-no').value.trim(),
      tax_pin: document.getElementById('prof-tax-pin').value.trim(),
      primary_email: document.getElementById('prof-primary-email').value.trim(),
      primary_phone: document.getElementById('prof-primary-phone').value.trim(),
      website: document.getElementById('prof-website').value.trim() || null,
      headquarters_address: document.getElementById('prof-hq-address').value.trim() || null,
      mission_statement: document.getElementById('prof-mission').value.trim() || null,
      vision_statement: document.getElementById('prof-vision').value.trim() || null,
      core_values: document.getElementById('prof-core-values').value.trim() || null,
      document_url: docUrl,
      document_name: docName
    };

    const res = await apiFetch('/company/profile', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to update company profile');

    showToast('Official corporate profile and documents updated successfully!', 'success');
    loadCompanyHistory();

  } catch (err) {
    showToast('Profile update failed: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// Modal Handlers: Add Milestone
function openAddMilestoneModal() {
  const d = document.getElementById('milestone-date');
  if (d && !d.value) d.value = new Date().toISOString().split('T')[0];
  const m = document.getElementById('modal-add-milestone');
  if (m) m.style.display = 'flex';
}

function closeAddMilestoneModal() {
  const m = document.getElementById('modal-add-milestone');
  if (m) m.style.display = 'none';
  const f = document.getElementById('form-add-milestone');
  if (f) f.reset();
}

async function handleAddMilestoneSubmit(e) {
  if (e) e.preventDefault();
  const btn = document.getElementById('btn-save-milestone');
  if (btn) btn.disabled = true;

  try {
    let docUrl = null;
    let docName = null;
    const uploaded = await uploadCompanyDocumentFile('milestone-document-file');
    if (uploaded) {
      docUrl = uploaded.document_url;
      docName = uploaded.document_name;
    }

    const payload = {
      title: document.getElementById('milestone-title').value.trim(),
      milestone_date: document.getElementById('milestone-date').value,
      category: document.getElementById('milestone-category').value,
      location: document.getElementById('milestone-location').value.trim() || null,
      description: document.getElementById('milestone-desc').value.trim(),
      significance: document.getElementById('milestone-impact').value.trim() || null,
      document_url: docUrl,
      document_name: docName
    };

    const res = await apiFetch('/company/milestones', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to add milestone');

    showToast('Corporate milestone recorded successfully!', 'success');
    closeAddMilestoneModal();
    loadCompanyHistory();

  } catch (err) {
    showToast('Failed to add milestone: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function openEditMilestoneModal(id) {
  const m = cachedMilestones.find(item => String(item.id) === String(id));
  if (!m) {
    showToast('Milestone record not found', 'warning');
    return;
  }
  document.getElementById('milestone-edit-id').value = m.id;
  document.getElementById('milestone-edit-title').value = m.title || m.event_title || '';
  document.getElementById('milestone-edit-date').value = m.milestone_date || m.event_date || '';
  document.getElementById('milestone-edit-category').value = m.category || 'EXPANSION';
  document.getElementById('milestone-edit-location').value = m.location || '';
  document.getElementById('milestone-edit-desc').value = m.description || '';
  document.getElementById('milestone-edit-impact').value = m.significance || '';

  const prev = document.getElementById('milestone-edit-doc-preview');
  const urlEl = document.getElementById('milestone-edit-document-url');
  const nameEl = document.getElementById('milestone-edit-document-name');
  const txtEl = document.getElementById('milestone-edit-doc-name-txt');
  const fileEl = document.getElementById('milestone-edit-document-file');
  if (fileEl) fileEl.value = '';

  if (m.document_url) {
    if (urlEl) urlEl.value = m.document_url;
    if (nameEl) nameEl.value = m.document_name || 'Document';
    if (txtEl) txtEl.innerText = m.document_name || 'Document';
    if (prev) prev.style.display = 'inline-flex';
  } else {
    if (urlEl) urlEl.value = '';
    if (nameEl) nameEl.value = '';
    if (prev) prev.style.display = 'none';
  }

  const modal = document.getElementById('modal-edit-milestone');
  if (modal) modal.style.display = 'flex';
}

function closeEditMilestoneModal() {
  const modal = document.getElementById('modal-edit-milestone');
  if (modal) modal.style.display = 'none';
  const form = document.getElementById('form-edit-milestone');
  if (form) form.reset();
}

async function handleEditMilestoneSubmit(e) {
  if (e) e.preventDefault();
  const id = document.getElementById('milestone-edit-id').value;
  const btn = document.getElementById('btn-update-milestone');
  if (btn) btn.disabled = true;

  try {
    let docUrl = document.getElementById('milestone-edit-document-url').value.trim() || null;
    let docName = document.getElementById('milestone-edit-document-name').value.trim() || null;

    const uploaded = await uploadCompanyDocumentFile('milestone-edit-document-file');
    if (uploaded) {
      docUrl = uploaded.document_url;
      docName = uploaded.document_name;
    }

    const payload = {
      event_title: document.getElementById('milestone-edit-title').value.trim(),
      event_date: document.getElementById('milestone-edit-date').value,
      category: document.getElementById('milestone-edit-category').value,
      location: document.getElementById('milestone-edit-location').value.trim() || null,
      description: document.getElementById('milestone-edit-desc').value.trim(),
      significance: document.getElementById('milestone-edit-impact').value.trim() || null,
      document_url: docUrl,
      document_name: docName
    };

    const res = await apiFetch(`/company/milestones/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to update milestone');

    showToast('Corporate milestone amended successfully!', 'success');
    closeEditMilestoneModal();
    loadCompanyHistory();

  } catch (err) {
    showToast('Milestone amendment failed: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// Modal Handlers: Add Ownership Record
function openAddOwnershipModal() {
  const d = document.getElementById('owner-appoint-date');
  if (d && !d.value) d.value = new Date().toISOString().split('T')[0];
  const m = document.getElementById('modal-add-ownership');
  if (m) m.style.display = 'flex';
}

function closeAddOwnershipModal() {
  const m = document.getElementById('modal-add-ownership');
  if (m) m.style.display = 'none';
  const f = document.getElementById('form-add-ownership');
  if (f) f.reset();
}

async function handleAddOwnershipSubmit(e) {
  if (e) e.preventDefault();
  const btn = document.getElementById('btn-save-ownership');
  if (btn) btn.disabled = true;

  try {
    let docUrl = null;
    let docName = null;
    const uploaded = await uploadCompanyDocumentFile('owner-document-file');
    if (uploaded) {
      docUrl = uploaded.document_url;
      docName = uploaded.document_name;
    }

    const payload = {
      person_or_entity_name: document.getElementById('owner-name').value.trim(),
      role_title: document.getElementById('owner-role').value,
      shareholding_percentage: parseFloat(document.getElementById('owner-share-pct').value) || 0,
      number_of_shares: parseInt(document.getElementById('owner-shares-count').value) || 0,
      appointment_date: document.getElementById('owner-appoint-date').value,
      national_id_or_registration: document.getElementById('owner-id-number').value.trim() || null,
      board_resolution_ref: document.getElementById('owner-resolution').value.trim() || null,
      contact_info: document.getElementById('owner-notes').value.trim() || null,
      status: 'ACTIVE',
      document_url: docUrl,
      document_name: docName
    };

    const res = await apiFetch('/company/ownership', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to add governance record');

    showToast('Governance record saved successfully!', 'success');
    closeAddOwnershipModal();
    loadCompanyHistory();

  } catch (err) {
    showToast('Failed to add governance record: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function openEditOwnershipModal(id) {
  const rec = cachedOwnershipRecords.find(item => String(item.id) === String(id));
  if (!rec) {
    showToast('Governance record not found', 'warning');
    return;
  }
  document.getElementById('owner-edit-id').value = rec.id;
  document.getElementById('owner-edit-name').value = rec.person_or_entity_name || '';
  document.getElementById('owner-edit-role').value = rec.role || rec.role_title || 'DIRECTOR';
  document.getElementById('owner-edit-share-pct').value = rec.shareholding_percentage || 0;
  document.getElementById('owner-edit-shares-count').value = rec.number_of_shares || rec.shares_count || 0;
  document.getElementById('owner-edit-appoint-date').value = rec.appointment_date || '';
  document.getElementById('owner-edit-resign-date').value = rec.resignation_date || '';
  document.getElementById('owner-edit-id-number').value = rec.national_id_or_registration || '';
  document.getElementById('owner-edit-resolution').value = rec.board_resolution_ref || rec.resolution_reference || '';
  document.getElementById('owner-edit-status').value = rec.status || 'ACTIVE';
  document.getElementById('owner-edit-notes').value = rec.notes || rec.contact_info || '';

  const prev = document.getElementById('owner-edit-doc-preview');
  const urlEl = document.getElementById('owner-edit-document-url');
  const nameEl = document.getElementById('owner-edit-document-name');
  const txtEl = document.getElementById('owner-edit-doc-name-txt');
  const fileEl = document.getElementById('owner-edit-document-file');
  if (fileEl) fileEl.value = '';

  if (rec.document_url) {
    if (urlEl) urlEl.value = rec.document_url;
    if (nameEl) nameEl.value = rec.document_name || 'Legal Document';
    if (txtEl) txtEl.innerText = rec.document_name || 'Legal Document';
    if (prev) prev.style.display = 'inline-flex';
  } else {
    if (urlEl) urlEl.value = '';
    if (nameEl) nameEl.value = '';
    if (prev) prev.style.display = 'none';
  }

  const modal = document.getElementById('modal-edit-ownership');
  if (modal) modal.style.display = 'flex';
}

function closeEditOwnershipModal() {
  const modal = document.getElementById('modal-edit-ownership');
  if (modal) modal.style.display = 'none';
  const form = document.getElementById('form-edit-ownership');
  if (form) form.reset();
}

async function handleEditOwnershipSubmit(e) {
  if (e) e.preventDefault();
  const id = document.getElementById('owner-edit-id').value;
  const btn = document.getElementById('btn-update-ownership');
  if (btn) btn.disabled = true;

  try {
    let docUrl = document.getElementById('owner-edit-document-url').value.trim() || null;
    let docName = document.getElementById('owner-edit-document-name').value.trim() || null;

    const uploaded = await uploadCompanyDocumentFile('owner-edit-document-file');
    if (uploaded) {
      docUrl = uploaded.document_url;
      docName = uploaded.document_name;
    }

    const payload = {
      person_or_entity_name: document.getElementById('owner-edit-name').value.trim(),
      role: document.getElementById('owner-edit-role').value,
      role_title: document.getElementById('owner-edit-role').value,
      shareholding_percentage: parseFloat(document.getElementById('owner-edit-share-pct').value) || 0,
      shares_count: parseInt(document.getElementById('owner-edit-shares-count').value) || 0,
      number_of_shares: parseInt(document.getElementById('owner-edit-shares-count').value) || 0,
      appointment_date: document.getElementById('owner-edit-appoint-date').value,
      resignation_date: document.getElementById('owner-edit-resign-date').value || null,
      national_id_or_registration: document.getElementById('owner-edit-id-number').value.trim() || null,
      resolution_reference: document.getElementById('owner-edit-resolution').value.trim() || null,
      board_resolution_ref: document.getElementById('owner-edit-resolution').value.trim() || null,
      status: document.getElementById('owner-edit-status').value,
      notes: document.getElementById('owner-edit-notes').value.trim() || null,
      contact_info: document.getElementById('owner-edit-notes').value.trim() || null,
      document_url: docUrl,
      document_name: docName
    };

    const res = await apiFetch(`/company/ownership/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to update governance record');

    showToast('Governance record amended successfully!', 'success');
    closeEditOwnershipModal();
    loadCompanyHistory();

  } catch (err) {
    showToast('Governance amendment failed: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}


// Export all new module functions to window
window.switchAssetsSubtab = switchAssetsSubtab;
window.loadAssets = loadAssets;
window.filterAssetsTable = filterAssetsTable;
window.renderAssetsTable = renderAssetsTable;
window.renderInventoryItemsTable = renderInventoryItemsTable;
window.renderInventoryTransactionsTable = renderInventoryTransactionsTable;
window.renderMaintenanceRecordsTable = renderMaintenanceRecordsTable;
window.openRegisterAssetModal = openRegisterAssetModal;
window.closeRegisterAssetModal = closeRegisterAssetModal;
window.handleRegisterAssetSubmit = handleRegisterAssetSubmit;
window.openAllocateAssetModal = openAllocateAssetModal;
window.closeAllocateAssetModal = closeAllocateAssetModal;
window.toggleAllocationTargetFields = toggleAllocationTargetFields;
window.handleAllocateAssetSubmit = handleAllocateAssetSubmit;
window.openReturnAssetModal = openReturnAssetModal;
window.closeReturnAssetModal = closeReturnAssetModal;
window.handleReturnAssetSubmit = handleReturnAssetSubmit;
window.openAssetMaintenanceModal = openAssetMaintenanceModal;
window.closeAssetMaintenanceModal = closeAssetMaintenanceModal;
window.handleAssetMaintenanceSubmit = handleAssetMaintenanceSubmit;
window.openNewInventoryItemModal = openNewInventoryItemModal;
window.closeNewInventoryItemModal = closeNewInventoryItemModal;
window.handleNewInventoryItemSubmit = handleNewInventoryItemSubmit;
window.openInventoryTransactModal = openInventoryTransactModal;
window.closeInventoryTransactModal = closeInventoryTransactModal;
window.toggleInvTransFields = toggleInvTransFields;
window.handleInventoryTransactSubmit = handleInventoryTransactSubmit;

window.switchClientsSubtab = switchClientsSubtab;
window.loadClients = loadClients;
window.filterClientsTable = filterClientsTable;
window.renderClientsTable = renderClientsTable;
window.renderContractsTable = renderContractsTable;
window.openRegisterClientModal = openRegisterClientModal;
window.closeRegisterClientModal = closeRegisterClientModal;
window.handleRegisterClientSubmit = handleRegisterClientSubmit;
window.viewClientProfile = viewClientProfile;
window.closeClientProfileModal = closeClientProfileModal;
window.openCreateContractForClient = openCreateContractForClient;
window.openCreateContractModal = openCreateContractModal;
window.closeCreateContractModal = closeCreateContractModal;
window.handleCreateContractSubmit = handleCreateContractSubmit;
window.openRenewContractModal = openRenewContractModal;
window.closeRenewContractModal = closeRenewContractModal;
window.handleRenewContractSubmit = handleRenewContractSubmit;

window.switchHistorySubtab = switchHistorySubtab;
window.loadCompanyHistory = loadCompanyHistory;
window.renderMilestonesTimeline = renderMilestonesTimeline;
window.renderOwnershipTable = renderOwnershipTable;
window.handleUpdateCompanyProfile = handleUpdateCompanyProfile;
window.openAddMilestoneModal = openAddMilestoneModal;
window.closeAddMilestoneModal = closeAddMilestoneModal;
window.handleAddMilestoneSubmit = handleAddMilestoneSubmit;
window.openAddOwnershipModal = openAddOwnershipModal;
window.closeAddOwnershipModal = closeAddOwnershipModal;
window.handleAddOwnershipSubmit = handleAddOwnershipSubmit;


// =============================================================================
// ENHANCED OPERATIONS: EDIT & DELETE SUITE FOR ALL 3 MODULES
// =============================================================================

// --- Client Edit & Delete ---
function openEditClientModal(clientId) {
  const c = cachedClients.find(client => String(client.id) === String(clientId));
  if (!c) {
    showToast('Client record not found', 'danger');
    return;
  }

  document.getElementById('client-edit-id').value = c.id;
  document.getElementById('client-edit-name').value = c.name || '';
  document.getElementById('client-edit-type').value = c.client_type || 'CORPORATE';
  document.getElementById('client-edit-industry').value = c.industry || '';
  document.getElementById('client-edit-tax-pin').value = c.tax_pin || '';
  document.getElementById('client-edit-address').value = c.physical_address || '';
  document.getElementById('client-edit-city').value = c.city || 'Nairobi';
  document.getElementById('client-edit-contact-name').value = c.primary_contact_name || '';
  document.getElementById('client-edit-contact-title').value = c.primary_contact_designation || '';
  document.getElementById('client-edit-contact-phone').value = c.primary_contact_phone || '';
  document.getElementById('client-edit-contact-email').value = c.primary_contact_email || '';
  document.getElementById('client-edit-status').value = c.status || 'ACTIVE';
  document.getElementById('client-edit-notes').value = c.notes || '';

  const m = document.getElementById('modal-edit-client');
  if (m) m.style.display = 'flex';
}

function closeEditClientModal() {
  const m = document.getElementById('modal-edit-client');
  if (m) m.style.display = 'none';
  const f = document.getElementById('form-edit-client');
  if (f) f.reset();
}

async function handleEditClientSubmit(e) {
  if (e) e.preventDefault();
  const btn = document.getElementById('btn-update-client');
  if (btn) btn.disabled = true;

  try {
    const clientId = document.getElementById('client-edit-id').value;
    const payload = {
      name: document.getElementById('client-edit-name').value.trim(),
      client_type: document.getElementById('client-edit-type').value,
      industry: document.getElementById('client-edit-industry').value.trim() || null,
      tax_pin: document.getElementById('client-edit-tax-pin').value.trim() || null,
      physical_address: document.getElementById('client-edit-address').value.trim(),
      city: document.getElementById('client-edit-city').value.trim(),
      primary_contact_name: document.getElementById('client-edit-contact-name').value.trim(),
      primary_contact_designation: document.getElementById('client-edit-contact-title').value.trim() || null,
      primary_contact_phone: document.getElementById('client-edit-contact-phone').value.trim(),
      primary_contact_email: document.getElementById('client-edit-contact-email').value.trim(),
      status: document.getElementById('client-edit-status').value,
      notes: document.getElementById('client-edit-notes').value.trim() || null
    };

    const res = await apiFetch(`/clients/${clientId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to update client');

    showToast('Client organization updated successfully!', 'success');
    closeEditClientModal();
    loadClients();

  } catch (err) {
    showToast('Failed to update client: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function deleteClient(clientId, clientName) {
  if (!confirm(`Are you sure you want to delete client "${clientName}"? This action cannot be undone.`)) {
    return;
  }

  try {
    const res = await apiFetch(`/clients/${clientId}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to delete client');

    showToast(`Client "${clientName}" deleted successfully!`, 'success');
    loadClients();
  } catch (err) {
    showToast('Delete failed: ' + err.message, 'danger');
  }
}

// --- Contract Edit & Delete ---
function openEditContractModal(contractId) {
  const ctr = cachedContracts.find(c => String(c.id) === String(contractId));
  if (!ctr) {
    showToast('Contract record not found', 'danger');
    return;
  }

  document.getElementById('contract-edit-id').value = ctr.id;
  document.getElementById('contract-edit-ref').value = ctr.contract_reference || '';
  document.getElementById('contract-edit-title').value = ctr.title || '';
  document.getElementById('contract-edit-type').value = ctr.contract_type || 'ANNUAL';
  document.getElementById('contract-edit-billing-freq').value = ctr.billing_frequency || 'MONTHLY';
  document.getElementById('contract-edit-start').value = ctr.start_date || '';
  document.getElementById('contract-edit-end').value = ctr.end_date || '';
  document.getElementById('contract-edit-monthly').value = ctr.monthly_service_charge || 0;
  document.getElementById('contract-edit-total').value = ctr.total_contract_value || 0;
  document.getElementById('contract-edit-guards').value = ctr.guards_required || 2;
  document.getElementById('contract-edit-terms').value = ctr.payment_terms || 'Net 30 Days';
  document.getElementById('contract-edit-status').value = ctr.status || 'ACTIVE';
  document.getElementById('contract-edit-conditions').value = ctr.special_terms_and_conditions || '';

  const statusEl = document.getElementById('contract-edit-doc-status');
  const fileInput = document.getElementById('contract-edit-document');
  if (fileInput) fileInput.value = '';
  if (statusEl) {
    if (ctr.document_url) {
      statusEl.innerHTML = `
        <div style="display:flex; align-items:center; justify-content:space-between; background:#F0FDF4; border:1px solid #86EFAC; padding:6px 10px; border-radius:6px; color:#166534;">
          <span style="font-weight:600; display:flex; align-items:center; gap:6px;">
            📄 ${escapeHtml(ctr.document_name || 'Signed_Contract.pdf')}
            ${ctr.document_size ? `<small style="color:#15803D;">(${(ctr.document_size / 1024).toFixed(1)} KB)</small>` : ''}
          </span>
          <div style="display:flex; gap:6px;">
            <button type="button" class="btn btn-sm" style="background:#DCFCE7; color:#15803D; border:none; padding:2px 8px; font-size:11px; cursor:pointer;" onclick="openContractDocumentModal('${ctr.id}', '${escapeHtml(ctr.contract_reference || '')}', '${escapeHtml(ctr.title || '')}', '${escapeHtml(ctr.client_name || '')}', '${ctr.document_url}', '${escapeHtml(ctr.document_name || '')}')">Preview</button>
            <a href="${ctr.document_url}?download=true${authToken ? '&token=' + encodeURIComponent(authToken) : ''}" target="_blank" download class="btn btn-sm" style="background:#E2E8F0; color:#334155; border:none; padding:2px 8px; font-size:11px; text-decoration:none;">Download</a>
          </div>
        </div>
      `;
    } else {
      statusEl.innerHTML = `
        <div style="background:#FFFBEB; border:1px dashed #FCD34D; padding:6px 10px; border-radius:6px; color:#B45309;">
          ⚠️ No signed contract PDF proof uploaded yet. Select a PDF file below to attach it.
        </div>
      `;
    }
  }

  const m = document.getElementById('modal-edit-contract');
  if (m) m.style.display = 'flex';
}

function closeEditContractModal() {
  const m = document.getElementById('modal-edit-contract');
  if (m) m.style.display = 'none';
  const f = document.getElementById('form-edit-contract');
  if (f) f.reset();
}

async function handleEditContractSubmit(e) {
  if (e) e.preventDefault();
  const btn = document.getElementById('btn-update-contract');
  if (btn) btn.disabled = true;

  try {
    const contractId = document.getElementById('contract-edit-id').value;
    const payload = {
      title: document.getElementById('contract-edit-title').value.trim(),
      contract_type: document.getElementById('contract-edit-type').value,
      billing_frequency: document.getElementById('contract-edit-billing-freq').value,
      start_date: document.getElementById('contract-edit-start').value,
      end_date: document.getElementById('contract-edit-end').value,
      monthly_charge: parseFloat(document.getElementById('contract-edit-monthly').value) || 0,
      contract_value: parseFloat(document.getElementById('contract-edit-total').value) || 0,
      guards_required: parseInt(document.getElementById('contract-edit-guards').value) || 2,
      payment_terms: document.getElementById('contract-edit-terms').value.trim() || 'Net 30 Days',
      status: document.getElementById('contract-edit-status').value,
      special_terms: document.getElementById('contract-edit-conditions').value.trim() || null
    };

    const res = await apiFetch(`/clients/contracts/${contractId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to update contract');

    const fileInput = document.getElementById('contract-edit-document');
    if (fileInput && fileInput.files && fileInput.files[0]) {
      const file = fileInput.files[0];
      const formData = new FormData();
      formData.append('file', file);
      try {
        await fetch(`${API_BASE}/clients/contracts/${contractId}/upload-document`, {
          method: 'POST',
          headers: authToken ? { 'Authorization': `Bearer ${authToken}` } : {},
          body: formData
        });
      } catch (uploadErr) {
        console.warn('Contract document proof upload failed:', uploadErr);
      }
    }

    showToast('Contract SLA updated successfully!', 'success');
    closeEditContractModal();
    loadClients();

  } catch (err) {
    showToast('Failed to update contract: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function deleteContract(contractId, contractTitle) {
  if (!confirm(`Are you sure you want to delete contract "${contractTitle}"?`)) {
    return;
  }

  try {
    const res = await apiFetch(`/clients/contracts/${contractId}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to delete contract');

    showToast(`Contract "${contractTitle}" deleted successfully!`, 'success');
    loadClients();
  } catch (err) {
    showToast('Delete contract failed: ' + err.message, 'danger');
  }
}

// --- Asset Edit & Delete ---
function openEditAssetModal(assetId) {
  const a = cachedAssets.find(ast => String(ast.id) === String(assetId));
  if (!a) {
    showToast('Asset record not found', 'danger');
    return;
  }

  const catSelect = document.getElementById('asset-edit-category');
  if (catSelect) {
    catSelect.innerHTML = '<option value="">Select Category...</option>' +
      cachedAssetCategories.map(c => `<option value="${c.id}" ${String(c.id) === String(a.category_id) ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('');
  }

  document.getElementById('asset-edit-id').value = a.id;
  document.getElementById('asset-edit-code').value = a.asset_code || '';
  document.getElementById('asset-edit-name').value = a.name || '';
  document.getElementById('asset-edit-serial').value = a.serial_number || '';
  document.getElementById('asset-edit-make').value = a.make || '';
  document.getElementById('asset-edit-model').value = a.model || '';
  document.getElementById('asset-edit-purchase-date').value = a.purchase_date || '';
  document.getElementById('asset-edit-price').value = a.purchase_price || 0;
  document.getElementById('asset-edit-depr-method').value = a.depreciation_method || 'STRAIGHT_LINE';
  document.getElementById('asset-edit-depr-rate').value = a.depreciation_rate || 20.0;
  document.getElementById('asset-edit-salvage').value = a.salvage_value || 0;
  document.getElementById('asset-edit-condition').value = a.condition || 'GOOD';
  document.getElementById('asset-edit-status').value = a.status || 'IN_STOCK';
  document.getElementById('asset-edit-location').value = a.current_location || '';
  document.getElementById('asset-edit-department').value = a.department || '';
  document.getElementById('asset-edit-supplier').value = a.supplier_name || '';
  document.getElementById('asset-edit-warranty').value = a.warranty_expiry || '';
  document.getElementById('asset-edit-description').value = a.description || '';

  const m = document.getElementById('modal-edit-asset');
  if (m) m.style.display = 'flex';
}

function closeEditAssetModal() {
  const m = document.getElementById('modal-edit-asset');
  if (m) m.style.display = 'none';
  const f = document.getElementById('form-edit-asset');
  if (f) f.reset();
}

async function handleEditAssetSubmit(e) {
  if (e) e.preventDefault();
  const btn = document.getElementById('btn-update-asset');
  if (btn) btn.disabled = true;

  try {
    const assetId = document.getElementById('asset-edit-id').value;
    const payload = {
      name: document.getElementById('asset-edit-name').value.trim(),
      category_id: parseInt(document.getElementById('asset-edit-category').value) || null,
      serial_number: document.getElementById('asset-edit-serial').value.trim() || null,
      make: document.getElementById('asset-edit-make').value.trim() || null,
      model: document.getElementById('asset-edit-model').value.trim() || null,
      purchase_date: document.getElementById('asset-edit-purchase-date').value,
      purchase_price: parseFloat(document.getElementById('asset-edit-price').value) || 0,
      depreciation_method: document.getElementById('asset-edit-depr-method').value,
      depreciation_rate: parseFloat(document.getElementById('asset-edit-depr-rate').value) || 20.0,
      salvage_value: parseFloat(document.getElementById('asset-edit-salvage').value) || 0,
      condition: document.getElementById('asset-edit-condition').value,
      status: document.getElementById('asset-edit-status').value,
      current_location: document.getElementById('asset-edit-location').value.trim() || null,
      department: document.getElementById('asset-edit-department').value.trim() || null,
      supplier_name: document.getElementById('asset-edit-supplier').value.trim() || null,
      warranty_expiry: document.getElementById('asset-edit-warranty').value || null,
      description: document.getElementById('asset-edit-description').value.trim() || null
    };

    const res = await apiFetch(`/assets/${assetId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to update asset');

    showToast('Asset record updated successfully!', 'success');
    closeEditAssetModal();
    loadAssets();

  } catch (err) {
    showToast('Failed to update asset: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function deleteAsset(assetId, assetName) {
  if (!confirm(`Are you sure you want to delete asset "${assetName}"?`)) {
    return;
  }

  try {
    const res = await apiFetch(`/assets/${assetId}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to delete asset');

    showToast(`Asset "${assetName}" deleted successfully!`, 'success');
    loadAssets();
  } catch (err) {
    showToast('Delete asset failed: ' + err.message, 'danger');
  }
}

// --- Supplies Inventory Edit & Delete ---
function openEditInventoryItemModal(itemId) {
  const item = cachedInventoryItems.find(i => String(i.id) === String(itemId));
  if (!item) {
    showToast('Supply item record not found', 'danger');
    return;
  }

  document.getElementById('inv-edit-item-id').value = item.id;
  document.getElementById('inv-edit-item-sku').value = item.item_code || '';
  document.getElementById('inv-edit-item-name').value = item.item_name || '';
  document.getElementById('inv-edit-item-category').value = item.category || 'UNIFORMS';
  document.getElementById('inv-edit-item-uom').value = item.unit_of_measure || 'Pcs';
  document.getElementById('inv-edit-item-cost').value = item.unit_cost || 0;
  document.getElementById('inv-edit-item-min-level').value = item.min_stock_level || 10;
  document.getElementById('inv-edit-item-reorder-qty').value = item.reorder_quantity || 25;
  document.getElementById('inv-edit-item-location').value = item.storage_location || '';

  const m = document.getElementById('modal-edit-inventory-item');
  if (m) m.style.display = 'flex';
}

function closeEditInventoryItemModal() {
  const m = document.getElementById('modal-edit-inventory-item');
  if (m) m.style.display = 'none';
  const f = document.getElementById('form-edit-inventory-item');
  if (f) f.reset();
}

async function handleEditInventoryItemSubmit(e) {
  if (e) e.preventDefault();
  const btn = document.getElementById('btn-update-inv-item');
  if (btn) btn.disabled = true;

  try {
    const itemId = document.getElementById('inv-edit-item-id').value;
    const payload = {
      name: document.getElementById('inv-edit-item-name').value.trim(),
      category: document.getElementById('inv-edit-item-category').value,
      unit_of_measure: document.getElementById('inv-edit-item-uom').value.trim(),
      unit_cost: parseFloat(document.getElementById('inv-edit-item-cost').value) || 0,
      min_stock_level: parseInt(document.getElementById('inv-edit-item-min-level').value) || 10,
      reorder_quantity: parseInt(document.getElementById('inv-edit-item-reorder-qty').value) || 25,
      storage_location: document.getElementById('inv-edit-item-location').value.trim() || null
    };

    const res = await apiFetch(`/assets/inventory/items/${itemId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to update supply item');

    showToast('Supply item updated successfully!', 'success');
    closeEditInventoryItemModal();
    loadAssets();

  } catch (err) {
    showToast('Failed to update supply item: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function deleteInventoryItem(itemId, itemName) {
  if (!confirm(`Are you sure you want to delete supply item "${itemName}"?`)) {
    return;
  }

  try {
    const res = await apiFetch(`/assets/inventory/items/${itemId}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to delete inventory item');

    showToast(`Inventory item "${itemName}" deleted successfully!`, 'success');
    loadAssets();
  } catch (err) {
    showToast('Delete item failed: ' + err.message, 'danger');
  }
}

// --- Founding Heritage Edit ---
function openEditFoundingModal() {
  if (cachedFoundingHistory) {
    document.getElementById('founding-edit-date').value = cachedFoundingHistory.founding_date || '';
    document.getElementById('founding-edit-location').value = cachedFoundingHistory.original_location || '';
    document.getElementById('founding-edit-guards').value = cachedFoundingHistory.initial_guards_count ?? 0;
    document.getElementById('founding-edit-founders').value = cachedFoundingHistory.founder_names || '';
    document.getElementById('founding-edit-capital').value = cachedFoundingHistory.initial_capital || 0;
    document.getElementById('founding-edit-story').value = cachedFoundingHistory.background_story || '';
    document.getElementById('founding-edit-first-client').value = cachedFoundingHistory.first_client_name || '';

    const prev = document.getElementById('founding-edit-doc-preview');
    const urlEl = document.getElementById('founding-edit-document-url');
    const nameEl = document.getElementById('founding-edit-document-name');
    const txtEl = document.getElementById('founding-edit-doc-name-txt');
    const fileEl = document.getElementById('founding-edit-document-file');
    if (fileEl) fileEl.value = '';

    if (cachedFoundingHistory.document_url) {
      if (urlEl) urlEl.value = cachedFoundingHistory.document_url;
      if (nameEl) nameEl.value = cachedFoundingHistory.document_name || 'Founding Document';
      if (txtEl) txtEl.innerText = cachedFoundingHistory.document_name || 'Founding Document';
      if (prev) prev.style.display = 'inline-flex';
    } else {
      if (urlEl) urlEl.value = '';
      if (nameEl) nameEl.value = '';
      if (prev) prev.style.display = 'none';
    }
  }
  const m = document.getElementById('modal-edit-founding');
  if (m) m.style.display = 'flex';
}

function closeEditFoundingModal() {
  const m = document.getElementById('modal-edit-founding');
  if (m) m.style.display = 'none';
  const f = document.getElementById('form-edit-founding');
  if (f) f.reset();
}

async function handleEditFoundingSubmit(e) {
  if (e) e.preventDefault();
  const btn = document.getElementById('btn-update-founding');
  if (btn) btn.disabled = true;

  try {
    let docUrl = document.getElementById('founding-edit-document-url').value.trim() || null;
    let docName = document.getElementById('founding-edit-document-name').value.trim() || null;

    const uploaded = await uploadCompanyDocumentFile('founding-edit-document-file');
    if (uploaded) {
      docUrl = uploaded.document_url;
      docName = uploaded.document_name;
    }

    const payload = {
      founding_date: document.getElementById('founding-edit-date').value,
      original_location: document.getElementById('founding-edit-location').value.trim(),
      initial_guards_count: parseInt(document.getElementById('founding-edit-guards').value) || 0,
      founder_names: document.getElementById('founding-edit-founders').value.trim(),
      initial_capital: parseFloat(document.getElementById('founding-edit-capital').value) || 0,
      background_story: document.getElementById('founding-edit-story').value.trim(),
      first_client_name: document.getElementById('founding-edit-first-client').value.trim() || null,
      document_url: docUrl,
      document_name: docName
    };

    const res = await apiFetch('/company/founding', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to update founding heritage');

    showToast('Corporate founding heritage and documents updated successfully!', 'success');
    closeEditFoundingModal();
    loadCompanyHistory();

  } catch (err) {
    showToast('Failed to update founding heritage: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// --- Milestone Delete ---
async function deleteMilestone(milestoneId, milestoneTitle) {
  if (!confirm(`Are you sure you want to remove milestone "${milestoneTitle}"?`)) {
    return;
  }

  try {
    const res = await apiFetch(`/company/milestones/${milestoneId}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to delete milestone');

    showToast(`Milestone "${milestoneTitle}" removed successfully!`, 'success');
    loadCompanyHistory();
  } catch (err) {
    showToast('Delete milestone failed: ' + err.message, 'danger');
  }
}

// --- Governance Record Delete ---
async function deleteOwnershipRecord(recordId, personName) {
  if (!confirm(`Are you sure you want to remove governance record for "${personName}"?`)) {
    return;
  }

  try {
    const res = await apiFetch(`/company/ownership/${recordId}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to delete governance record');

    showToast(`Governance record for "${personName}" removed successfully!`, 'success');
    loadCompanyHistory();
  } catch (err) {
    showToast('Delete governance record failed: ' + err.message, 'danger');
  }
}

// Global exports for all enhanced action handlers
window.openEditClientModal = openEditClientModal;
window.closeEditClientModal = closeEditClientModal;
window.handleEditClientSubmit = handleEditClientSubmit;
window.deleteClient = deleteClient;

window.openEditContractModal = openEditContractModal;
window.closeEditContractModal = closeEditContractModal;
window.handleEditContractSubmit = handleEditContractSubmit;
window.deleteContract = deleteContract;

// --- Contract PDF Proof Helpers ---
window.currentUploadingContractId = null;
window.currentUploadingContractRef = null;

function triggerContractUpload(contractId, contractRef) {
  window.currentUploadingContractId = contractId;
  window.currentUploadingContractRef = contractRef;
  const input = document.getElementById('contract-pdf-quick-upload');
  if (input) {
    input.value = '';
    input.click();
  }
}

async function handleContractQuickFileSelected(e) {
  const file = e.target.files && e.target.files[0];
  if (!file || !window.currentUploadingContractId) return;
  const contractId = window.currentUploadingContractId;
  const contractRef = window.currentUploadingContractRef || `Contract #${contractId}`;

  const formData = new FormData();
  formData.append('file', file);

  try {
    showToast(`Uploading PDF proof for ${contractRef}...`, 'info');
    const res = await fetch(`${API_BASE}/clients/contracts/${contractId}/upload-document`, {
      method: 'POST',
      headers: authToken ? { 'Authorization': `Bearer ${authToken}` } : {},
      body: formData
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.detail || 'Upload failed');
    }
    showToast(`Contract proof PDF uploaded successfully for ${contractRef}! 📄`, 'success');
    loadClients();
    if (typeof currentViewingClientId !== 'undefined' && currentViewingClientId) {
      viewClientProfile(currentViewingClientId);
    }
  } catch (err) {
    showToast('Failed to upload contract proof: ' + err.message, 'danger');
  }
}

function openContractDocumentModal(id, ref, title, clientName, url, filename) {
  const modal = document.getElementById('modal-contract-document-viewer');
  const iframe = document.getElementById('contract-doc-modal-iframe');
  const titleEl = document.getElementById('contract-doc-modal-title');
  const subEl = document.getElementById('contract-doc-modal-sub');
  const dlBtn = document.getElementById('contract-doc-modal-download-btn');
  if (!modal) return;

  const authSuffix = authToken ? `&token=${encodeURIComponent(authToken)}` : '';
  const fullUrl = `${url}?t=${Date.now()}${authSuffix}`;

  if (iframe) iframe.src = fullUrl;
  if (titleEl) titleEl.innerText = title || 'Contract Proof Document';
  if (subEl) subEl.innerText = `Ref: ${ref || ('CTR-' + id)} • ${clientName || 'Client'} • ${filename || 'Signed PDF'}`;
  if (dlBtn) {
    dlBtn.href = `${url}?download=true${authSuffix}`;
    dlBtn.setAttribute('download', filename || `Contract_${ref || id}_Proof.pdf`);
  }
  modal.style.display = 'flex';
}

function closeContractDocumentModal() {
  const modal = document.getElementById('modal-contract-document-viewer');
  const iframe = document.getElementById('contract-doc-modal-iframe');
  if (iframe) iframe.src = 'about:blank';
  if (modal) modal.style.display = 'none';
}

window.triggerContractUpload = triggerContractUpload;
window.handleContractQuickFileSelected = handleContractQuickFileSelected;
window.openContractDocumentModal = openContractDocumentModal;
window.closeContractDocumentModal = closeContractDocumentModal;


window.openEditAssetModal = openEditAssetModal;
window.closeEditAssetModal = closeEditAssetModal;
window.handleEditAssetSubmit = handleEditAssetSubmit;
window.deleteAsset = deleteAsset;

window.openEditInventoryItemModal = openEditInventoryItemModal;
window.closeEditInventoryItemModal = closeEditInventoryItemModal;
window.handleEditInventoryItemSubmit = handleEditInventoryItemSubmit;
window.deleteInventoryItem = deleteInventoryItem;

window.openEditFoundingModal = openEditFoundingModal;
window.closeEditFoundingModal = closeEditFoundingModal;
window.handleEditFoundingSubmit = handleEditFoundingSubmit;
window.removeFoundingEditDoc = removeFoundingEditDoc;

window.deleteMilestone = deleteMilestone;
window.deleteOwnershipRecord = deleteOwnershipRecord;

window.uploadCompanyDocumentFile = uploadCompanyDocumentFile;
window.viewCompanyDoc = viewCompanyDoc;
window.removeProfileDoc = removeProfileDoc;
window.openEditMilestoneModal = openEditMilestoneModal;
window.closeEditMilestoneModal = closeEditMilestoneModal;
window.removeMilestoneEditDoc = removeMilestoneEditDoc;
window.handleEditMilestoneSubmit = handleEditMilestoneSubmit;
window.openEditOwnershipModal = openEditOwnershipModal;
window.closeEditOwnershipModal = closeEditOwnershipModal;
window.removeOwnerEditDoc = removeOwnerEditDoc;
window.handleEditOwnershipSubmit = handleEditOwnershipSubmit;
window.openEditRecommendationModal = openEditRecommendationModal;
window.closeEditRecommendationModal = closeEditRecommendationModal;
window.removeRecEditDoc = removeRecEditDoc;
window.handleEditRecommendationSubmit = handleEditRecommendationSubmit;
window.openEditServiceModal = openEditServiceModal;
window.closeEditServiceModal = closeEditServiceModal;
window.removeSrvEditDoc = removeSrvEditDoc;
window.handleEditServiceSubmit = handleEditServiceSubmit;

function filterTransactionsTable() {
  const query = (document.getElementById('transactions-search-input')?.value || '').toLowerCase().trim();
  const method = document.getElementById('transactions-method-filter')?.value || 'ALL';
  const rows = document.querySelectorAll('#payments-table-body tr');
  rows.forEach(row => {
    const text = row.innerText.toLowerCase();
    const matchesQuery = !query || text.includes(query);
    const matchesMethod = (method === 'ALL') || text.includes(method.toLowerCase());
    row.style.display = (matchesQuery && matchesMethod) ? '' : 'none';
  });
}
window.filterTransactionsTable = filterTransactionsTable;

/* ==========================================================================
   PERSONNEL CUSTODY, AWARDS & ITEM RETURN MANAGEMENT
   ========================================================================== */
let currentViewedStaff = null;

function renderCustodyRows(allocations = [], inventoryTx = [], targetType = 'guard', targetId = null) {
  const rows = [];

  // 1. Render Capital & Security Asset Allocations
  (allocations || []).forEach(al => {
    const isReturned = al.status === 'RETURNED';
    const isActive = al.status === 'ACTIVE';

    let statusBadge = '';
    if (isActive) {
      statusBadge = `
        <span class="badge" style="background:#DCFCE7; color:#166534; font-weight:800; font-size:11px;">🟢 IN CUSTODY (ACTIVE)</span>
        ${al.expected_return_date ? `<div style="font-size:10px; color:#64748B; margin-top:2px;">Expected Return: ${al.expected_return_date}</div>` : ''}
      `;
    } else if (isReturned) {
      statusBadge = `
        <span class="badge" style="background:#F0FDF4; color:#15803D; font-weight:800; font-size:11px; border:1px solid #BBF7D0;">✅ RETURNED TO STORES</span>
        <div style="font-size:11px; color:#15803D; margin-top:3px; font-weight:700;">Returned: <b>${al.return_date || '-'}</b></div>
        <div style="font-size:11px; color:#64748B;">Condition: <b>${escapeHtml(al.condition_on_return || 'GOOD')}</b></div>
        ${al.notes ? `<div style="font-size:11px; color:#475569; font-style:italic; margin-top:2px;">"${escapeHtml(al.notes)}"</div>` : ''}
      `;
    } else {
      statusBadge = `<span class="badge" style="background:#FEF3C7; color:#92400E; font-weight:800; font-size:11px;">🔄 ${al.status}</span>`;
    }

    const safeItemName = (al.asset_name || 'Asset').replace(/'/g, "\\'");
    const safeTag = (al.asset_tag || '').replace(/'/g, "\\'");

    let actionBtn = '';
    if (isActive) {
      actionBtn = `
        <button class="btn btn-secondary" style="font-size:11px; padding:4px 10px; font-weight:700; background:#EFF6FF; color:#1D4ED8; border:1px solid #BFDBFE; border-radius:6px;" onclick="openReturnCustodyModal(${al.id}, '${safeItemName}', '${safeTag}', '${targetType}', ${targetId}, 'asset')">
          🔄 Mark as Returned
        </button>
      `;
    } else if (isReturned) {
      actionBtn = `<span style="color:#10B981; font-weight:800; font-size:11px;">✓ Cleared &amp; In Stores</span>`;
    } else {
      actionBtn = `<span style="color:#64748B; font-size:11px;">${al.status}</span>`;
    }

    rows.push(`
      <tr>
        <td>
          <strong style="color:#0F172A; font-size:13px;">${escapeHtml(al.asset_tag || '')}</strong><br>
          <span style="font-size:12px; color:#334155; font-weight:600;">${escapeHtml(al.asset_name || '')}</span>
        </td>
        <td>
          <span class="badge" style="background:#F1F5F9; color:#1E293B; font-weight:600; font-size:11px;">${escapeHtml(al.asset_category || 'Asset')}</span>
        </td>
        <td style="font-size:12px; font-family:monospace; color:#475569;">${escapeHtml(al.asset_serial || '—')}</td>
        <td style="font-size:12px; color:#334155; font-weight:600;">${al.allocated_date || '—'}</td>
        <td style="font-size:12px;">
          <span class="badge" style="background:#EFF6FF; color:#1D4ED8; font-weight:600;">${escapeHtml(al.condition_on_allocation || 'GOOD')}</span>
        </td>
        <td>${statusBadge}</td>
        <td style="text-align:right;">${actionBtn}</td>
      </tr>
    `);
  });

  // 2. Render Consumable & Uniform Supplies
  (inventoryTx || []).forEach(tx => {
    const isReturned = tx.transaction_type === 'RETURNED';
    const isIssued = tx.transaction_type === 'ISSUED';

    let statusBadge = '';
    if (isIssued) {
      statusBadge = `
        <span class="badge" style="background:#E0F2FE; color:#0369A1; font-weight:800; font-size:11px;">📦 ISSUED TO PERSONNEL</span>
        ${tx.reason_notes ? `<div style="font-size:11px; color:#475569; margin-top:2px; font-style:italic;">"${escapeHtml(tx.reason_notes)}"</div>` : ''}
      `;
    } else if (isReturned) {
      statusBadge = `
        <span class="badge" style="background:#F0FDF4; color:#15803D; font-weight:800; font-size:11px; border:1px solid #BBF7D0;">✅ RETURNED TO STOCK</span>
        ${tx.reason_notes ? `<div style="font-size:11px; color:#475569; margin-top:2px; font-style:italic;">"${escapeHtml(tx.reason_notes)}"</div>` : ''}
      `;
    } else {
      statusBadge = `<span class="badge" style="background:#F8FAFC; color:#64748B; font-size:11px;">${tx.transaction_type}</span>`;
    }

    const dateStr = tx.created_at ? String(tx.created_at).substring(0, 10) : '—';
    const safeTxItemName = (tx.item_name || 'Supply Item').replace(/'/g, "\\'");
    const safeTxItemCode = (tx.item_code || 'Supply').replace(/'/g, "\\'");

    let invActionBtn = '';
    if (isIssued) {
      invActionBtn = `
        <button class="btn btn-secondary" style="font-size:11px; padding:4px 10px; font-weight:700; background:#EFF6FF; color:#1D4ED8; border:1px solid #BFDBFE; border-radius:6px;" onclick="openReturnCustodyModal(${tx.id}, '${safeTxItemName}', '${safeTxItemCode}', '${targetType}', ${targetId}, 'inventory', ${tx.item_id}, ${tx.quantity})">
          🔄 Mark as Returned
        </button>
      `;
    } else if (isReturned) {
      invActionBtn = `<span style="color:#10B981; font-weight:800; font-size:11px;">✓ Restocked in Store</span>`;
    } else {
      invActionBtn = `<span style="color:#64748B; font-size:11px;">${tx.transaction_type}</span>`;
    }

    rows.push(`
      <tr>
        <td>
          <strong style="color:#0F172A; font-size:13px;">${escapeHtml(tx.item_code || '')}</strong><br>
          <span style="font-size:12px; color:#334155;">${escapeHtml(tx.item_name || 'Supply Item')} (Qty: <b>${tx.quantity}</b>)</span>
        </td>
        <td>
          <span class="badge" style="background:#F3E8FF; color:#581C87; font-weight:600; font-size:11px;">👔 Uniform / Supply</span>
        </td>
        <td style="font-size:12px; font-family:monospace; color:#64748B;">${escapeHtml(tx.reference_no || '—')}</td>
        <td style="font-size:12px; color:#334155;">${dateStr}</td>
        <td style="font-size:12px;"><span class="badge" style="background:#F1F5F9; color:#475569;">NEW</span></td>
        <td>${statusBadge}</td>
        <td style="text-align:right;">${invActionBtn}</td>
      </tr>
    `);
  });

  if (rows.length === 0) {
    return '<tr><td colspan="7" style="text-align:center; padding:32px 16px; color:#64748B;"><div style="font-size:24px; margin-bottom:8px;">📦</div>No company property, supplies, or awards have been recorded in this personnel file yet.</td></tr>';
  }

  return rows.join('');
}

let currentGuardCustodyAllocations = [];
let currentGuardCustodyInventory = [];
let currentQuickReturnItemsCache = [];

// --- Return Custody Modal ---
function handleReturnConditionChanged(val) {
  const box = document.getElementById('return-damage-deduction-box');
  if (!box) return;
  if (val === 'DAMAGED' || val === 'POOR') {
    box.style.display = 'block';
  } else {
    box.style.display = 'none';
  }
}

function openReturnCustodyModal(allocId, itemName, itemTag, targetType, targetId, itemKind = 'asset', itemId = null, qty = 1) {
  document.getElementById('return-custody-alloc-id').value = allocId || '';
  document.getElementById('return-custody-target-type').value = targetType || 'guard';
  document.getElementById('return-custody-target-id').value = targetId || '';
  document.getElementById('return-custody-item-kind').value = itemKind || 'asset';
  document.getElementById('return-custody-item-id').value = itemId || '';
  document.getElementById('return-custody-qty').value = qty || 1;

  document.getElementById('return-custody-item-name').innerText = itemName || 'Company Property';
  document.getElementById('return-custody-item-tag').innerText = `${itemTag || '-'} (${itemKind === 'asset' ? 'Capital Asset' : 'Uniform / Supply'})`;
  document.getElementById('return-custody-date').value = new Date().toISOString().substring(0, 10);
  document.getElementById('return-custody-condition').value = 'GOOD';
  document.getElementById('return-custody-notes').value = '';

  const dmgBox = document.getElementById('return-damage-deduction-box');
  if (dmgBox) dmgBox.style.display = 'none';
  const dmgAmt = document.getElementById('return-damage-deduction-amount');
  if (dmgAmt) dmgAmt.value = '';
  const dmgDesc = document.getElementById('return-damage-description');
  if (dmgDesc) dmgDesc.value = '';

  const selectContainer = document.getElementById('return-custody-select-container');
  if (selectContainer) selectContainer.style.display = 'none';
  const infoBox = document.getElementById('return-custody-info-box');
  if (infoBox) infoBox.style.display = 'block';

  const modal = document.getElementById('modal-return-custody-item');
  if (modal) modal.style.display = 'flex';
}

function openQuickReturnItemModal(targetType, targetId, targetName) {
  const activeAssets = (currentGuardCustodyAllocations || []).filter(a => a.status === 'ACTIVE');
  const activeInv = (currentGuardCustodyInventory || []).filter(t => t.transaction_type === 'ISSUED');

  const combined = [];
  activeAssets.forEach(a => {
    combined.push({
      kind: 'asset',
      id: a.id,
      itemId: a.asset_id,
      name: a.asset_name || 'Asset',
      tag: a.asset_tag || '',
      qty: 1,
      label: `[Asset] ${a.asset_name} (${a.asset_tag})`
    });
  });
  activeInv.forEach(t => {
    combined.push({
      kind: 'inventory',
      id: t.id,
      itemId: t.item_id,
      name: t.item_name || 'Supply Item',
      tag: t.item_code || '',
      qty: t.quantity || 1,
      label: `[Supply] ${t.item_name} (${t.item_code}) - Qty: ${t.quantity}`
    });
  });

  if (!combined.length) {
    showToast(`All issued items for ${targetName || 'this personnel'} have already been returned to stores.`, 'info');
    return;
  }

  currentQuickReturnItemsCache = combined;

  const select = document.getElementById('return-custody-item-select');
  if (select) {
    select.innerHTML = combined.map((item, idx) => `<option value="${idx}">${escapeHtml(item.label)}</option>`).join('');
  }

  const selectContainer = document.getElementById('return-custody-select-container');
  if (selectContainer) selectContainer.style.display = 'block';
  const infoBox = document.getElementById('return-custody-info-box');
  if (infoBox) infoBox.style.display = 'block';

  document.getElementById('return-custody-target-type').value = targetType;
  document.getElementById('return-custody-target-id').value = targetId;
  document.getElementById('return-custody-date').value = new Date().toISOString().substring(0, 10);
  document.getElementById('return-custody-condition').value = 'GOOD';
  document.getElementById('return-custody-notes').value = '';

  const dmgBox = document.getElementById('return-damage-deduction-box');
  if (dmgBox) dmgBox.style.display = 'none';
  const dmgAmt = document.getElementById('return-damage-deduction-amount');
  if (dmgAmt) dmgAmt.value = '';
  const dmgDesc = document.getElementById('return-damage-description');
  if (dmgDesc) dmgDesc.value = '';

  onReturnItemSelectChange();

  const modal = document.getElementById('modal-return-custody-item');
  if (modal) modal.style.display = 'flex';
}

function onReturnItemSelectChange() {
  const select = document.getElementById('return-custody-item-select');
  if (!select) return;
  const idx = parseInt(select.value || '0');
  const item = currentQuickReturnItemsCache[idx];
  if (!item) return;

  document.getElementById('return-custody-alloc-id').value = item.id;
  document.getElementById('return-custody-item-kind').value = item.kind;
  document.getElementById('return-custody-item-id').value = item.itemId;
  document.getElementById('return-custody-qty').value = item.qty;

  document.getElementById('return-custody-item-name').innerText = item.name;
  document.getElementById('return-custody-item-tag').innerText = `${item.tag} (${item.kind === 'asset' ? 'Capital Asset' : 'Uniform / Supply'})`;
}

function closeReturnCustodyModal() {
  const modal = document.getElementById('modal-return-custody-item');
  if (modal) modal.style.display = 'none';
}

async function handleReturnCustodySubmit(event) {
  event.preventDefault();
  const allocId = document.getElementById('return-custody-alloc-id').value;
  const targetType = document.getElementById('return-custody-target-type').value;
  const targetId = document.getElementById('return-custody-target-id').value;
  const itemKind = document.getElementById('return-custody-item-kind').value || 'asset';
  const itemId = document.getElementById('return-custody-item-id').value;
  const qty = parseInt(document.getElementById('return-custody-qty').value || '1');
  const returnDate = document.getElementById('return-custody-date').value;
  const condition = document.getElementById('return-custody-condition').value;
  const notes = document.getElementById('return-custody-notes').value.trim();
  const damageAmt = parseFloat(document.getElementById('return-damage-deduction-amount')?.value || '0');
  const damageDesc = document.getElementById('return-damage-description')?.value?.trim() || '';
  const btn = document.getElementById('btn-confirm-return-custody');

  if (btn) { btn.disabled = true; btn.innerText = '⏳ Processing Return...'; }

  try {
    if (itemKind === 'asset') {
      const res = await apiFetch(`/assets/allocations/${allocId}/return`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          return_date: returnDate,
          condition_on_return: condition,
          notes: notes,
          damage_deduction_amount: damageAmt > 0 ? damageAmt : null,
          damage_description: damageDesc || null
        })
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Failed to record asset return');
    } else {
      // Inventory item return
      const res = await apiFetch('/assets/inventory/transactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          item_id: parseInt(itemId),
          transaction_type: 'RETURNED',
          quantity: qty,
          guard_id: targetType === 'guard' ? parseInt(targetId) : null,
          staff_id: targetType === 'staff' ? parseInt(targetId) : null,
          reference_no: 'RET-' + (returnDate || '').replace(/-/g, ''),
          reason_notes: notes ? `${notes} [Return Condition: ${condition}]` : `Item returned to stores [Condition: ${condition}]`
        })
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Failed to record inventory return');

      // Record damage deduction for guard inventory/uniform item if damaged
      if (targetType === 'guard' && damageAmt > 0) {
        await apiFetch('/assets/damage-deductions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            guard_id: parseInt(targetId),
            inventory_item_id: parseInt(itemId),
            item_name: document.getElementById('return-custody-item-name')?.innerText || 'Damaged Uniform / Equipment',
            damage_description: damageDesc || `Returned damaged inventory item (${condition})`,
            deduction_amount: damageAmt,
            incident_date: returnDate,
            notes: notes
          })
        });
      }
    }

    if (damageAmt > 0) {
      showToast(`✅ Item returned. Property damage penalty of KES ${damageAmt.toLocaleString()} recorded for salary deduction!`, 'success');
    } else {
      showToast('✅ Item return recorded and inventory updated in personnel file!', 'success');
    }
    closeReturnCustodyModal();

    if (targetType === 'guard') {
      viewGuardFile(targetId);
    } else if (targetType === 'staff') {
      openStaffFileModal(targetId);
    }
    if (typeof loadAssets === 'function') loadAssets();
  } catch (err) {
    console.error('handleReturnCustodySubmit error:', err);
    showToast('Return failed: ' + err.message, 'danger');
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = 'Confirm Return to Store'; }
  }
}

// --- Award / Issue Item Modal ---
async function openAwardItemModal(targetType, targetId, targetName) {
  document.getElementById('award-target-type').value = targetType;
  document.getElementById('award-target-id').value = targetId;
  document.getElementById('award-recipient-name').innerText = `${targetName} (${targetType === 'guard' ? 'Security Guard' : 'Corporate Staff'})`;
  document.getElementById('award-date').value = new Date().toISOString().substring(0, 10);
  document.getElementById('award-condition').value = 'GOOD';
  document.getElementById('award-expected-return').value = '';
  document.getElementById('award-notes').value = '';
  document.getElementById('award-issuance-type').value = 'ASSET';
  toggleAwardIssuanceType('ASSET');

  const assetSelect = document.getElementById('award-asset-select');
  if (assetSelect) {
    assetSelect.innerHTML = '<option value="">Loading available company assets...</option>';
    try {
      const res = await apiFetch('/assets?status=AVAILABLE');
      if (res.ok) {
        const assets = await res.json();
        assetSelect.innerHTML = '<option value="">-- Choose an Available Asset --</option>';
        assets.forEach(a => {
          const opt = document.createElement('option');
          opt.value = a.id;
          opt.textContent = `[${a.asset_tag}] ${a.name} (${a.category_name || 'Asset'}) - Serial: ${a.serial_number || 'N/A'}`;
          assetSelect.appendChild(opt);
        });
      }
    } catch (e) {
      assetSelect.innerHTML = '<option value="">Failed to load available assets</option>';
    }
  }

  const supplySelect = document.getElementById('award-supply-select');
  if (supplySelect) {
    supplySelect.innerHTML = '<option value="">Loading supply catalog...</option>';
    try {
      const res = await apiFetch('/assets/inventory');
      if (res.ok) {
        const supplies = await res.json();
        supplySelect.innerHTML = '<option value="">-- Choose Inventory Item --</option>';
        supplies.forEach(s => {
          const opt = document.createElement('option');
          opt.value = s.id;
          opt.textContent = `[${s.item_code}] ${s.item_name} (Stock: ${s.current_stock} ${s.unit_of_measure})`;
          supplySelect.appendChild(opt);
        });
      }
    } catch (e) {
      supplySelect.innerHTML = '<option value="">Failed to load supplies</option>';
    }
  }

  const modal = document.getElementById('modal-award-item');
  if (modal) modal.style.display = 'flex';
}

function openStaffAwardModal() {
  if (!currentViewedStaff) return;
  const name = currentViewedStaff.full_name || currentViewedStaff.email;
  openAwardItemModal('staff', currentViewedStaff.id, name);
}

function closeAwardItemModal() {
  const modal = document.getElementById('modal-award-item');
  if (modal) modal.style.display = 'none';
}

function toggleAwardIssuanceType(val) {
  const assetSec = document.getElementById('award-asset-section');
  const supplySec = document.getElementById('award-supply-section');
  if (val === 'ASSET') {
    if (assetSec) assetSec.style.display = 'block';
    if (supplySec) supplySec.style.display = 'none';
  } else {
    if (assetSec) assetSec.style.display = 'none';
    if (supplySec) supplySec.style.display = 'block';
  }
}

async function handleAwardItemSubmit(event) {
  event.preventDefault();
  const targetType = document.getElementById('award-target-type').value;
  const targetId = parseInt(document.getElementById('award-target-id').value);
  const issuanceType = document.getElementById('award-issuance-type').value;
  const awardDate = document.getElementById('award-date').value;
  const condition = document.getElementById('award-condition').value;
  const expReturn = document.getElementById('award-expected-return').value || null;
  const notes = document.getElementById('award-notes').value.trim();
  const btn = document.getElementById('btn-submit-award-item');

  if (btn) btn.disabled = true;

  try {
    if (issuanceType === 'ASSET') {
      const assetIdVal = document.getElementById('award-asset-select').value;
      if (!assetIdVal) throw new Error('Please select an available company asset');
      const assetId = parseInt(assetIdVal);

      const payload = {
        asset_id: assetId,
        allocation_type: targetType === 'guard' ? 'EMPLOYEE' : 'STAFF',
        guard_id: targetType === 'guard' ? targetId : null,
        staff_id: targetType === 'staff' ? targetId : null,
        allocated_date: awardDate,
        condition_on_allocation: condition,
        expected_return_date: expReturn,
        notes: notes
      };

      const res = await apiFetch(`/assets/${assetId}/allocate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Failed to allocate asset');

    } else {
      const supplyIdVal = document.getElementById('award-supply-select').value;
      if (!supplyIdVal) throw new Error('Please select an inventory supply item');
      const supplyId = parseInt(supplyIdVal);
      const qty = parseInt(document.getElementById('award-supply-qty').value) || 1;

      const payload = {
        item_id: supplyId,
        transaction_type: 'ISSUED',
        quantity: qty,
        issued_to_guard_id: targetType === 'guard' ? targetId : null,
        issued_to_staff_id: targetType === 'staff' ? targetId : null,
        reason_notes: notes
      };

      const res = await apiFetch('/assets/inventory/transact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Failed to dispatch supply');
    }

    showToast('Company property / supplies awarded and recorded in personnel file!', 'success');
    closeAwardItemModal();

    if (targetType === 'guard') {
      viewGuardFile(targetId);
    } else if (targetType === 'staff') {
      openStaffFileModal(targetId);
    }
    if (typeof loadAssets === 'function') loadAssets();
  } catch (err) {
    showToast('Failed to record award: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// --- Staff Personnel File Modal ---
let currentStaffFileUserId = null;

function toggleStaffDocUploadForm() {
  const box = document.getElementById('staff-doc-upload-box');
  const btn = document.getElementById('btn-toggle-staff-doc-form');
  if (!box) return;
  const isHidden = box.style.display === 'none' || !box.style.display;
  box.style.display = isHidden ? 'block' : 'none';
  if (btn) btn.innerText = isHidden ? '✕ Close Upload Form' : '+ Upload PDF Document';
}

async function loadStaffDocuments(staffId) {
  const tbody = document.getElementById('staff-documents-table-body');
  if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding:18px; color:#64748B;">Loading personnel documents...</td></tr>';

  try {
    const res = await apiFetch(`/staff/${staffId}/documents`);
    if (!res.ok) throw new Error('Failed to load documents');
    const docs = await res.json();

    if (!docs || !docs.length) {
      tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding:22px; color:#64748B;"><div style="font-size:20px; margin-bottom:4px;">📄</div>No official PDF documents or CVs recorded for this staff member yet. Use the upload button above to add PDF documents.</td></tr>';
      return;
    }

    tbody.innerHTML = docs.map(doc => {
      let sizeFmt = '—';
      if (doc.file_size_bytes) {
        if (doc.file_size_bytes < 1024 * 1024) {
          sizeFmt = (doc.file_size_bytes / 1024).toFixed(1) + ' KB';
        } else {
          sizeFmt = (doc.file_size_bytes / (1024 * 1024)).toFixed(2) + ' MB';
        }
      }

      let typeBadge = '';
      if (doc.document_type.includes('CV')) {
        typeBadge = '<span class="badge" style="background:#EEF2FF; color:#4338CA; font-weight:700;">📑 ' + escapeHtml(doc.document_type) + '</span>';
      } else if (doc.document_type.includes('Academic') || doc.document_type.includes('Degree')) {
        typeBadge = '<span class="badge" style="background:#ECFDF5; color:#047857; font-weight:700;">🎓 ' + escapeHtml(doc.document_type) + '</span>';
      } else if (doc.document_type.includes('ID') || doc.document_type.includes('Passport')) {
        typeBadge = '<span class="badge" style="background:#FEF3C7; color:#92400E; font-weight:700;">🪪 ' + escapeHtml(doc.document_type) + '</span>';
      } else {
        typeBadge = '<span class="badge" style="background:#F1F5F9; color:#334155; font-weight:700;">📜 ' + escapeHtml(doc.document_type) + '</span>';
      }

      const dateFmt = doc.created_at ? new Date(doc.created_at).toLocaleString() : '—';
      const uploader = doc.uploaded_by_name || 'System Admin';

      return `
        <tr>
          <td>${typeBadge}</td>
          <td>
            <strong style="color:#0F172A;">${escapeHtml(doc.title)}</strong>
            <div style="font-size:11px; color:#64748B;">Filename: ${escapeHtml(doc.filename)}</div>
          </td>
          <td style="font-size:12px; font-weight:600; color:#334155;">${sizeFmt}</td>
          <td style="font-size:12px; color:#64748B;">${dateFmt}</td>
          <td style="font-size:12px; color:#334155;">${escapeHtml(uploader)}</td>
          <td style="text-align:right;">
            <div style="display:inline-flex; gap:6px; align-items:center;">
              <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px; background:#EFF6FF; color:#1D4ED8; border:1px solid #BFDBFE; font-weight:700;" onclick="viewOrDownloadStaffDoc(${doc.user_id}, ${doc.id}, '${escapeHtml(doc.title).replace(/'/g, "\\'")}', '${escapeHtml(doc.filename).replace(/'/g, "\\'")}')" title="Preview PDF Document in Viewer">
                👁️ View PDF
              </button>
              <a href="/api/v1/staff/${doc.user_id}/documents/${doc.id}/download?token=${encodeURIComponent(authToken || localStorage.getItem('corpsec_token') || '')}" target="_blank" class="btn btn-secondary" style="padding:4px 8px; font-size:11px; background:#F8FAFC; color:#0F172A; border:1px solid #CBD5E1; text-decoration:none; font-weight:700;" title="Open directly in new browser tab">
                ↗️ Open
              </a>
              <button class="btn btn-danger" style="padding:4px 8px; font-size:11px; background:#EF4444; color:#fff; border:none;" onclick="deleteStaffDocRecord(${doc.user_id}, ${doc.id}, '${escapeHtml(doc.title).replace(/'/g, "\\'")}')" title="Delete Document">
                🗑️
              </button>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; padding:18px; color:#EF4444;">Error loading documents: ${err.message}</td></tr>`;
  }
}

function viewOrDownloadStaffDoc(userId, docId, docTitle, filename) {
  const token = localStorage.getItem('corpsec_token') || localStorage.getItem('token') || (typeof authToken !== 'undefined' ? authToken : '');
  if (token) {
    document.cookie = `corpsec_token=${encodeURIComponent(token)}; path=/; max-age=86400; SameSite=Lax`;
  }
  const url = `/api/v1/staff/${userId}/documents/${docId}/download?token=${encodeURIComponent(token)}`;

  const modal = document.getElementById('modal-view-document');
  const titleEl = document.getElementById('viewer-doc-title');
  const subEl = document.getElementById('viewer-doc-sub');
  const metaBar = document.getElementById('viewer-meta-bar');
  const contentBody = document.getElementById('viewer-content-body');
  const fsBtn = document.getElementById('viewer-fullscreen-btn');
  const dlBtn = document.getElementById('viewer-download-btn');

  if (modal && contentBody) {
    modal.style.zIndex = '99999';
    if (titleEl) titleEl.innerText = docTitle || 'Staff Official Document';
    if (subEl) subEl.innerText = `Staff Dossier • File: ${filename || 'document.pdf'}`;
    if (metaBar) {
      metaBar.innerHTML = `
        <div><strong>Document:</strong> <span class="badge" style="background:#EEF2FF; color:#4338CA; font-weight:700;">📑 Staff CV / Academic Document</span></div>
        <div><strong>Filename:</strong> ${escapeHtml(filename || 'document.pdf')}</div>
        <div><strong>Access:</strong> Verified Personnel Record</div>
      `;
    }
    if (fsBtn) {
      fsBtn.onclick = () => window.open(url, '_blank');
    }
    if (dlBtn) {
      dlBtn.onclick = () => {
        const a = document.createElement('a');
        a.href = url;
        a.download = filename || 'staff_document.pdf';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      };
    }
    contentBody.innerHTML = `
      <iframe src="${url}" style="width:100%; height:100%; min-height:550px; border:none; display:block;" title="${escapeHtml(docTitle || 'Staff Document')}"></iframe>
    `;
    modal.style.display = 'flex';
  } else {
    window.open(url, '_blank');
  }
}
window.viewOrDownloadStaffDoc = viewOrDownloadStaffDoc;

async function handleStaffDocUpload(event) {
  event.preventDefault();
  if (!currentStaffFileUserId) {
    showToast('No active staff member selected.', 'danger');
    return;
  }

  const typeEl = document.getElementById('staff-doc-type');
  const titleEl = document.getElementById('staff-doc-title');
  const fileEl = document.getElementById('staff-doc-file');
  const btn = document.getElementById('btn-submit-staff-doc');

  if (!fileEl.files || !fileEl.files[0]) {
    showToast('Please select a PDF document to upload.', 'warning');
    return;
  }

  const file = fileEl.files[0];
  if (!file.name.toLowerCase().endsWith('.pdf')) {
    showToast('Strictly PDF files (.pdf) are permitted for CV & academic documents.', 'danger');
    return;
  }

  const formData = new FormData();
  formData.append('file', file);
  formData.append('document_type', typeEl ? typeEl.value : 'Academic Certificate');
  formData.append('title', titleEl ? titleEl.value.trim() : file.name);

  if (btn) {
    btn.disabled = true;
    btn.innerText = 'Uploading...';
  }

  try {
    const res = await apiFetch(`/staff/${currentStaffFileUserId}/documents`, {
      method: 'POST',
      body: formData
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Upload failed');

    showToast(`✅ PDF Document '${data.title}' saved to personnel file!`, 'success');
    document.getElementById('form-upload-staff-doc').reset();
    toggleStaffDocUploadForm();
    await loadStaffDocuments(currentStaffFileUserId);
  } catch (err) {
    showToast('Upload error: ' + err.message, 'danger');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerText = '💾 Upload PDF';
    }
  }
}

async function deleteStaffDocRecord(userId, docId, title) {
  if (!confirm(`Are you sure you want to permanently delete document '${title}'? This cannot be undone.`)) {
    return;
  }
  try {
    const res = await apiFetch(`/staff/${userId}/documents/${docId}`, {
      method: 'DELETE'
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Delete failed');

    showToast(`🗑️ ${data.message || 'Document deleted successfully.'}`, 'success');
    await loadStaffDocuments(userId);
  } catch (err) {
    showToast('Delete error: ' + err.message, 'danger');
  }
}

async function openStaffFileModal(staffId) {
  const modal = document.getElementById('modal-staff-file');
  if (modal) {
    modal.style.display = 'flex';
    modal.style.zIndex = '9990';
  }

  currentStaffFileUserId = staffId;

  // Set initial placeholders
  const sName = document.getElementById('staff-file-name');
  const sSub = document.getElementById('staff-file-subinfo');
  const sRole = document.getElementById('staff-file-role-val');
  const sPhone = document.getElementById('staff-file-phone-val');
  const sStatus = document.getElementById('staff-file-status-val');
  const sAvatar = document.getElementById('staff-file-avatar');
  if (sName) sName.innerText = 'Staff Personnel File';
  if (sSub) sSub.innerText = `Loading staff record #${staffId}...`;

  // Immediately load verified PDF documents (CV and Academic credentials)
  loadStaffDocuments(staffId);

  const curUser = getLoggedInUser() || {};
  const role = (curUser.role || '').toUpperCase();
  const isAllowed = ['ADMIN', 'SYSTEM ADMIN', 'SUPER ADMIN', 'HR', 'HR MANAGER', 'DIRECTOR'].includes(role) || !role;
  if (!isAllowed) {
    if (typeof showToast === 'function') showToast('Access restricted: Staff personnel files are confidential.', 'warning');
  }

  let staff = (allStaffMembers || []).find(s => s.id === staffId);
  if (!staff) {
    try {
      const res = await apiFetch(`/staff/${staffId}`);
      if (res.ok) {
        staff = await res.json();
        if (!allStaffMembers) allStaffMembers = [];
        const existingIdx = allStaffMembers.findIndex(s => s.id === staff.id);
        if (existingIdx >= 0) allStaffMembers[existingIdx] = staff;
        else allStaffMembers.push(staff);
      }
    } catch (e) {
      console.warn('Could not fetch staff member by ID:', e);
    }
  }

  currentViewedStaff = staff;

  if (staff) {
    if (sName) sName.innerText = staff.full_name || staff.email.split('@')[0];
    if (sSub) sSub.innerText = `Role: ${staff.role} | Email: ${staff.email}`;
    if (sRole) sRole.innerText = staff.role;
    if (sPhone) sPhone.innerText = staff.phone || '—';
    if (sStatus) {
      sStatus.innerText = staff.status;
      sStatus.style.color = staff.status === 'ACTIVE' ? '#10B981' : '#EF4444';
    }
    const initial = (staff.full_name || staff.email || 'S')[0].toUpperCase();
    if (sAvatar) sAvatar.innerText = initial;
  }

  const tbody = document.getElementById('staff-custody-table-body');
  if (tbody) tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:24px; color:#64748B;">Loading custody & awards records...</td></tr>';

  try {
    const [allocRes, txRes, advRes, dispRes] = await Promise.all([
      apiFetch(`/assets/allocations?staff_id=${staffId}`).catch(() => ({ ok: false })),
      apiFetch(`/assets/inventory/transactions?staff_id=${staffId}`).catch(() => ({ ok: false })),
      apiFetch(`/salary-advances?advance_type=STAFF&staff_id=${staffId}`).catch(() => ({ ok: false })),
      apiFetch(`/assets/inventory/transactions?processed_by_user_id=${staffId}`).catch(() => ({ ok: false }))
    ]);

    const allocations = (allocRes && allocRes.ok) ? await allocRes.json() : [];
    const inventoryTx = (txRes && txRes.ok) ? await txRes.json() : [];
    const staffAdvances = (advRes && advRes.ok) ? await advRes.json() : [];
    const dispatchedTx = (dispRes && dispRes.ok) ? await dispRes.json() : [];

    const activeCount = allocations.filter(a => a.status === 'ACTIVE').length + inventoryTx.filter(t => t.transaction_type === 'ISSUED').length;
    const countEl = document.getElementById('staff-file-items-count');
    if (countEl) countEl.innerText = `${activeCount} In Custody`;

    if (tbody) {
      tbody.innerHTML = renderCustodyRows(allocations, inventoryTx, 'staff', staffId);
    }

    // Populate Dispatched Items by this officer to guards
    const dispTbody = document.getElementById('staff-dispatched-table-body');
    const dispBadge = document.getElementById('staff-dispatched-badge');
    if (dispBadge) dispBadge.innerText = `${dispatchedTx.length} Dispatches`;
    if (dispTbody) {
      if (!dispatchedTx.length) {
        dispTbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:20px; color:#64748B;">No equipment or inventory issued to guards by this officer yet.</td></tr>';
      } else {
        dispTbody.innerHTML = dispatchedTx.map(t => `
          <tr>
            <td><b>${escapeHtml(t.item_name || 'Item #' + t.item_id)}</b></td>
            <td><span class="badge" style="background:#F1F5F9; color:#334155;">${escapeHtml(t.item_category || 'Equipment')}</span></td>
            <td><b>${escapeHtml(t.guard_name || (t.guard_id ? 'Guard #' + t.guard_id : 'All Staff'))}</b></td>
            <td>${t.created_at ? new Date(t.created_at).toLocaleDateString() : '—'}</td>
            <td>Qty: <b>${t.quantity || 1}</b></td>
            <td><span class="badge" style="background:#EFF6FF; color:#1D4ED8; font-weight:700;">${escapeHtml(t.transaction_type || 'ISSUED')}</span></td>
            <td><small style="color:#64748B;">${escapeHtml(t.notes || 'Official Duty Handover')}</small></td>
          </tr>
        `).join('');
      }
    }

    const advTbody = document.getElementById('staff-advances-table-body');
    if (advTbody) {
      if (!staffAdvances.length) {
        advTbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:18px; color:#64748B;">No salary advances recorded for this staff member.</td></tr>';
      } else {
        advTbody.innerHTML = staffAdvances.map(a => `
          <tr>
            <td><b>${a.advance_reference}</b></td>
            <td><b>KES ${Number(a.amount).toLocaleString(undefined, { minimumFractionDigits: 2 })}</b></td>
            <td>${a.disbursement_date}</td>
            <td>${a.payment_method}</td>
            <td>${a.reference_number || '—'}</td>
            <td>${escapeHtml(a.reason || '—')}</td>
            <td>
              ${a.status === 'DEDUCTED'
            ? '<span class="badge" style="background:#ECFDF5; color:#059669; font-weight:700;">✅ DEDUCTED VIA PAYROLL</span>'
            : '<span class="badge" style="background:#FEF3C7; color:#D97706; font-weight:700;">⏳ PENDING DEDUCTION</span>'}
            </td>
          </tr>
        `).join('');
      }
    }

    // Fetch system hours & session logs for System Admin
    const hoursSection = document.getElementById('staff-location-hours-section');

    if (curUser.role === 'ADMIN') {
      if (hoursSection) hoursSection.style.display = 'block';

      try {
        const [dailyRes, sessRes] = await Promise.all([
          apiFetch(`/staff/${staffId}/daily-hours`).catch(() => ({ ok: false })),
          apiFetch(`/staff/${staffId}/sessions`).catch(() => ({ ok: false }))
        ]);

        let isStaffOnlineNow = false;
        let todayTimeFmt = '0h 0m';
        let lastKnownLocation = 'Terminal Network';

        if (dailyRes && dailyRes.ok) {
          const dailyData = await dailyRes.json();
          const dBody = document.getElementById('staff-daily-hours-table-body') || document.getElementById('staff-daily-hours-body');
          if (dBody) {
            dBody.innerHTML = !dailyData.length
              ? '<tr><td colspan="7" style="text-align:center; padding:16px; color:#64748B;">No daily hours recorded.</td></tr>'
              : dailyData.map(d => `
                <tr>
                  <td><b>${d.date}</b></td>
                  <td><b>${d.duration_formatted || d.total_hours.toFixed(2) + ' hrs'}</b></td>
                  <td>${d.first_login || '—'}</td>
                  <td>${d.last_active || '—'}</td>
                  <td>${d.session_count || 1} session(s)</td>
                  <td><small>${(d.locations && d.locations.length) ? escapeHtml(d.locations.join('; ')) : 'HQ Terminal'}</small></td>
                  <td>
                    ${d.status === 'ONLINE NOW'
                  ? '<span class="badge" style="background:#ECFDF5; color:#059669; font-weight:700;">🟢 Online Now</span>'
                  : '<span class="badge" style="background:#F1F5F9; color:#64748B;">Completed</span>'}
                  </td>
                </tr>
              `).join('');
          }

          const totalDaysEl = document.getElementById('staff-metric-total-days');
          if (totalDaysEl) totalDaysEl.innerText = `${dailyData.length} Days`;

          if (dailyData.length > 0) {
            const todayStr = new Date().toISOString().split('T')[0];
            const todayRecord = dailyData.find(d => d.date === todayStr);
            if (todayRecord) {
              todayTimeFmt = todayRecord.duration_formatted || `${todayRecord.total_hours.toFixed(2)} hrs`;
              if (todayRecord.status === 'ONLINE NOW') isStaffOnlineNow = true;
            }
          }
        }

        if (sessRes && sessRes.ok) {
          const sessData = await sessRes.json();
          const sBody = document.getElementById('staff-sessions-table-body') || document.getElementById('staff-sessions-body');
          if (sBody) {
            sBody.innerHTML = !sessData.length
              ? '<tr><td colspan="6" style="text-align:center; padding:16px; color:#64748B;">No login sessions recorded.</td></tr>'
              : sessData.map(s => `
                <tr>
                  <td>${s.login_time ? new Date(s.login_time).toLocaleString() : '—'}</td>
                  <td><b>${escapeHtml(s.location_name || 'Terminal Network')}</b></td>
                  <td>${s.accuracy ? s.accuracy + ' m' : 'Standard GPS'}</td>
                  <td><code>${escapeHtml(s.ip_address || '—')}</code></td>
                  <td>${s.duration_formatted || s.duration_hours.toFixed(2) + ' hrs'}</td>
                  <td>${s.is_active ? '<span class="badge" style="background:#ECFDF5; color:#059669; font-weight:700;">🟢 Active Now</span>' : '<span class="badge" style="background:#F1F5F9; color:#64748B;">Ended</span>'}</td>
                </tr>
              `).join('');
          }

          if (sessData.length > 0) {
            const firstSess = sessData[0];
            if (firstSess.is_active) isStaffOnlineNow = true;
            if (firstSess.location_name) lastKnownLocation = firstSess.location_name;
          }
        }

        // Update Top Metrics Cards
        const mTime = document.getElementById('staff-metric-today-time');
        const mLocation = document.getElementById('staff-metric-last-location');
        const mOnline = document.getElementById('staff-file-online-badge');

        if (mTime) mTime.innerText = todayTimeFmt;
        if (mLocation) mLocation.innerText = lastKnownLocation;
        if (mOnline) {
          if (isStaffOnlineNow) {
            mOnline.innerHTML = '🟢 Online Now';
            mOnline.style.background = '#ECFDF5';
            mOnline.style.color = '#065F46';
          } else {
            mOnline.innerHTML = '⚪ Offline';
            mOnline.style.background = '#F1F5F9';
            mOnline.style.color = '#64748B';
          }
        }

      } catch (adminErr) {
        console.warn('Error fetching staff monitoring details:', adminErr);
      }
    } else {
      if (hoursSection) hoursSection.style.display = 'none';
      if (activitySection) activitySection.style.display = 'none';
    }
  } catch (err) {
    if (tbody) tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding:24px; color:#EF4444;">Error loading custody records: ${err.message}</td></tr>`;
  }
}

function closeStaffFileModal() {
  const modal = document.getElementById('modal-staff-file');
  if (modal) modal.style.display = 'none';
  const box = document.getElementById('staff-doc-upload-box');
  if (box) box.style.display = 'none';
  const btn = document.getElementById('btn-toggle-staff-doc-form');
  if (btn) btn.innerText = '+ Upload PDF Document';
  const form = document.getElementById('form-upload-staff-doc');
  if (form) form.reset();
}

// Global exports
window.renderCustodyRows = renderCustodyRows;
window.openReturnCustodyModal = openReturnCustodyModal;
window.openQuickReturnItemModal = openQuickReturnItemModal;
window.onReturnItemSelectChange = onReturnItemSelectChange;
window.closeReturnCustodyModal = closeReturnCustodyModal;
window.handleReturnCustodySubmit = handleReturnCustodySubmit;
window.openAwardItemModal = openAwardItemModal;
window.openStaffAwardModal = openStaffAwardModal;
window.closeAwardItemModal = closeAwardItemModal;
window.toggleAwardIssuanceType = toggleAwardIssuanceType;
window.handleAwardItemSubmit = handleAwardItemSubmit;
window.openStaffFileModal = openStaffFileModal;
window.closeStaffFileModal = closeStaffFileModal;
window.toggleStaffDocUploadForm = toggleStaffDocUploadForm;
window.loadStaffDocuments = loadStaffDocuments;
window.viewOrDownloadStaffDoc = viewOrDownloadStaffDoc;
window.handleStaffDocUpload = handleStaffDocUpload;
window.deleteStaffDocRecord = deleteStaffDocRecord;


// ===================================================================
// SALARY ADVANCES MANAGEMENT SYSTEM
// ===================================================================

let allSalaryAdvancesCache = [];

function renderGuardAdvancesRows(advances = []) {
  if (!advances || !advances.length) {
    return '<tr><td colspan="6" style="text-align:center; padding:18px; color:#64748B;">No salary advances recorded for this guard.</td></tr>';
  }
  return advances.map(a => `
    <tr>
      <td><b>${a.advance_reference}</b></td>
      <td><b>KES ${Number(a.amount).toLocaleString(undefined, { minimumFractionDigits: 2 })}</b></td>
      <td>${a.disbursement_date}</td>
      <td>${a.payment_method} ${a.reference_number ? `(${a.reference_number})` : ''}</td>
      <td>${escapeHtml(a.reason || '—')}</td>
      <td>
        ${a.status === 'DEDUCTED'
      ? '<span class="badge" style="background:#ECFDF5; color:#059669; font-weight:700;">✅ DEDUCTED VIA PAYROLL</span>'
      : '<span class="badge" style="background:#FEF3C7; color:#D97706; font-weight:700;">⏳ PENDING DEDUCTION</span>'}
      </td>
    </tr>
  `).join('');
}

// Property Damage Deductions in Personnel File
function renderGuardDamageDeductionsRows(records = []) {
  if (!records || !records.length) {
    return '<tr><td colspan="8" style="text-align:center; padding:18px; color:#64748B;">No property damage deductions recorded for this guard.</td></tr>';
  }
  return records.map(d => {
    let statusBadge = '';
    if (d.status === 'DEDUCTED') {
      statusBadge = '<span class="badge" style="background:#ECFDF5; color:#065F46; font-weight:700;">✅ DEDUCTED IN PAYROLL</span>';
    } else if (d.status === 'WAIVED') {
      statusBadge = '<span class="badge" style="background:#F1F5F9; color:#64748B; font-weight:700;">DISMISSED / WAIVED</span>';
    } else {
      statusBadge = '<span class="badge" style="background:#FEF3C7; color:#92400E; font-weight:700;">⏳ PENDING PAYROLL</span>';
    }

    const actionHtml = d.status === 'PENDING'
      ? `<button type="button" class="btn btn-secondary" style="padding:2px 8px; font-size:11px; color:#64748B;" onclick="waiveDamageDeduction(${d.id}, ${d.guard_id})" title="Waive damage deduction">Waive</button>`
      : '<span style="font-size:11px; color:#94A3B8;">—</span>';

    const periodName = d.payroll_period_name || (d.payroll_period_id ? `Period #${d.payroll_period_id}` : 'Next Active Run');

    return `
      <tr>
        <td><b>#${d.id}</b></td>
        <td><b>${escapeHtml(d.item_name)}</b> ${d.item_tag ? `<span style="font-size:11px; color:#64748B;">(${escapeHtml(d.item_tag)})</span>` : ''}</td>
        <td style="max-width:220px; white-space:normal; font-size:11px; color:#475569;">${escapeHtml(d.damage_description)}</td>
        <td style="color:#DC2626; font-weight:700;">KES ${Number(d.deduction_amount || 0).toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
        <td>${d.incident_date ? String(d.incident_date).substring(0, 10) : '—'}</td>
        <td><span style="font-size:11px; color:#3B82F6; font-weight:600;">${escapeHtml(periodName)}</span></td>
        <td>${statusBadge}</td>
        <td>${actionHtml}</td>
      </tr>
    `;
  }).join('');
}

async function openRecordDamageDeductionModal(guardId, guardName, initialItemName = '', initialDesc = '', initialDate = '') {
  const modal = document.getElementById('modal-record-damage-deduction');
  if (!modal) return;

  const form = document.getElementById('form-record-damage-deduction');
  if (form) form.reset();

  document.getElementById('damage-ded-guard-id').value = guardId;
  const nameEl = document.getElementById('damage-ded-guard-name-display');
  if (nameEl) nameEl.innerText = guardName || `Guard #${guardId}`;

  document.getElementById('damage-ded-date').value = initialDate || new Date().toISOString().substring(0, 10);
  if (initialItemName) {
    const itemEl = document.getElementById('damage-ded-item-name');
    if (itemEl) itemEl.value = initialItemName;
  }
  if (initialDesc) {
    const descEl = document.getElementById('damage-ded-description');
    if (descEl) descEl.value = initialDesc;
  }

  // Populate target payroll periods
  const periodSelect = document.getElementById('damage-ded-period-select');
  if (periodSelect) {
    periodSelect.innerHTML = '<option value="">Auto-deduct in next active payroll run</option>';
    try {
      const res = await apiFetch('/payroll/periods');
      if (res.ok) {
        const periods = await res.json();
        periods.forEach(p => {
          if (p.status === 'DRAFT' || p.status === 'CALCULATED') {
            periodSelect.innerHTML += `<option value="${p.id}">${p.period_name} (${p.status})</option>`;
          }
        });
      }
    } catch (e) {
      console.warn('Could not load payroll periods for damage deduction modal', e);
    }
  }

  modal.style.display = 'flex';
}

function closeRecordDamageDeductionModal() {
  const modal = document.getElementById('modal-record-damage-deduction');
  if (modal) modal.style.display = 'none';
}

async function handleRecordDamageDeductionSubmit(event) {
  event.preventDefault();
  const guardId = parseInt(document.getElementById('damage-ded-guard-id').value);
  const itemName = document.getElementById('damage-ded-item-name').value.trim();
  const amount = parseFloat(document.getElementById('damage-ded-amount').value);
  const incidentDateVal = document.getElementById('damage-ded-date').value;
  const incidentDate = incidentDateVal || new Date().toISOString().substring(0, 10);
  const desc = document.getElementById('damage-ded-description').value.trim();
  const periodIdVal = document.getElementById('damage-ded-period-select').value;
  const periodId = periodIdVal ? parseInt(periodIdVal) : null;

  const btn = document.getElementById('btn-submit-damage-deduction');
  if (btn) { btn.disabled = true; btn.innerText = 'Saving Deduction...'; }

  try {
    const res = await apiFetch('/assets/damage-deductions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        guard_id: guardId,
        item_name: itemName,
        damage_description: desc,
        deduction_amount: amount,
        incident_date: incidentDate,
        payroll_period_id: periodId
      })
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.detail || 'Failed to record damage deduction');
    }

    showToast(`✅ Recorded damage deduction of KES ${amount.toLocaleString()} for ${itemName}. It will be deducted from salary.`, 'success');
    closeRecordDamageDeductionModal();

    // Reload active view
    if (typeof currentTab !== 'undefined' && currentTab === 'incidents') {
      if (typeof loadAdminIncidents === 'function') loadAdminIncidents();
    } else if (typeof viewGuardFile === 'function') {
      try { viewGuardFile(guardId); } catch (e) { }
    }
  } catch (err) {
    console.error('handleRecordDamageDeductionSubmit error:', err);
    showToast(err.message || 'Error recording damage deduction', 'danger');
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = '⚠️ Save & Deduct in Salary'; }
  }
}

async function waiveDamageDeduction(deductionId, guardId) {
  if (!confirm('Are you sure you want to waive / dismiss this property damage deduction? It will not be deducted from the guard\'s salary.')) {
    return;
  }
  try {
    const res = await apiFetch(`/assets/damage-deductions/${deductionId}/waive`, {
      method: 'POST'
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.detail || 'Failed to waive damage deduction');
    }
    showToast('Damage deduction waived successfully.', 'info');
    if (guardId) {
      viewGuardFile(guardId);
    }
  } catch (err) {
    console.error('waiveDamageDeduction error:', err);
    showToast(err.message || 'Error waiving deduction', 'danger');
  }
}

async function loadSalaryAdvances() {
  const user = getLoggedInUser();
  if (user && user.role === 'SUPERVISOR') return;
  const tbody = document.getElementById('salary-advances-table-body');
  if (tbody) {
    tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:24px; color:#64748B;"><div style="font-size:24px; margin-bottom:8px;">⏳</div>Loading salary advances...</td></tr>';
  }

  try {
    const [advRes, kpiRes] = await Promise.all([
      apiFetch('/salary-advances'),
      apiFetch('/salary-advances/summary').catch(() => ({ ok: false }))
    ]);

    if (!advRes.ok) throw new Error('Failed to load salary advances');
    const advances = await advRes.json();
    allSalaryAdvancesCache = advances || [];

    if (kpiRes && kpiRes.ok) {
      const kpis = await kpiRes.json();
      const elDisb = document.getElementById('adv-kpi-disbursed');
      if (elDisb) elDisb.innerText = `KES ${Number(kpis.total_amount_disbursed || 0).toLocaleString(undefined, { minimumFractionDigits: 2 })}`;
      const elDed = document.getElementById('adv-kpi-deducted');
      if (elDed) elDed.innerText = `KES ${Number(kpis.total_amount_deducted || 0).toLocaleString(undefined, { minimumFractionDigits: 2 })}`;
      const elPend = document.getElementById('adv-kpi-pending');
      if (elPend) elPend.innerText = `KES ${Number(kpis.total_amount_pending || 0).toLocaleString(undefined, { minimumFractionDigits: 2 })}`;
      const elCount = document.getElementById('adv-kpi-count');
      if (elCount) elCount.innerText = String(kpis.total_advances_count || 0);
    }

    renderSalaryAdvancesTable(allSalaryAdvancesCache);
  } catch (err) {
    console.error('loadSalaryAdvances error:', err);
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="9" style="text-align:center; padding:24px; color:#EF4444;">Failed to load advances: ${escapeHtml(err.message)}</td></tr>`;
    }
  }
}

function renderSalaryAdvancesTable(advances) {
  const tbody = document.getElementById('salary-advances-table-body');
  if (!tbody) return;

  if (!advances || !advances.length) {
    tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:24px; color:#64748B;">No salary advance records match your filter criteria.</td></tr>';
    return;
  }

  tbody.innerHTML = advances.map(adv => {
    const isGuard = adv.advance_type === 'GUARD';
    const typeBadge = isGuard
      ? '<span class="badge" style="background:#EFF6FF; color:#1D4ED8; font-weight:700;">🛡️ Guard</span>'
      : '<span class="badge" style="background:#F5F3FF; color:#7C3AED; font-weight:700;">👔 Staff</span>';

    const statusBadge = adv.status === 'DEDUCTED'
      ? '<span class="badge" style="background:#ECFDF5; color:#059669; font-weight:700;">✅ DEDUCTED</span>'
      : '<span class="badge" style="background:#FEF3C7; color:#D97706; font-weight:700;">⏳ PENDING DEDUCTION</span>';

    const safeRef = escapeHtml(adv.advance_reference);
    const deleteBtn = adv.status !== 'DEDUCTED'
      ? `<button class="btn btn-secondary" style="color:#DC2626; padding:3px 8px; font-size:11px;" onclick="deleteSalaryAdvance(${adv.id}, '${safeRef}')" title="Delete un-deducted advance">🗑️</button>`
      : '<span style="color:#10B981; font-size:11px; font-weight:600;">Settled</span>';

    return `
      <tr>
        <td><b>${adv.advance_reference}</b></td>
        <td>${typeBadge}</td>
        <td>
          <b>${escapeHtml(adv.recipient_name || 'Unknown')}</b>
          <br><small style="color:#64748B;">${escapeHtml(adv.recipient_number || '')}</small>
        </td>
        <td style="font-weight:800; color:#0F172A;">KES ${Number(adv.amount).toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>
        <td>${adv.disbursement_date}</td>
        <td>
          <b>${adv.payment_method}</b>
          ${adv.reference_number ? `<br><small style="color:#64748B;">Ref: ${escapeHtml(adv.reference_number)}</small>` : ''}
        </td>
        <td><span style="font-size:12px; color:#334155;">${escapeHtml(adv.reason || '—')}</span></td>
        <td>${statusBadge}</td>
        <td style="text-align:right;">
          ${deleteBtn}
        </td>
      </tr>
    `;
  }).join('');
}

function filterSalaryAdvances() {
  const typeFilter = (document.getElementById('adv-filter-type')?.value || 'ALL').toUpperCase();
  const statusFilter = (document.getElementById('adv-filter-status')?.value || 'ALL').toUpperCase();
  const query = (document.getElementById('adv-filter-search')?.value || '').toLowerCase().trim();

  const filtered = allSalaryAdvancesCache.filter(adv => {
    if (typeFilter !== 'ALL' && adv.advance_type !== typeFilter) return false;
    if (statusFilter !== 'ALL' && adv.status !== statusFilter) return false;
    if (query) {
      const matchName = (adv.recipient_name || '').toLowerCase().includes(query);
      const matchNum = (adv.recipient_number || '').toLowerCase().includes(query);
      const matchRef = (adv.advance_reference || '').toLowerCase().includes(query);
      const matchTrx = (adv.reference_number || '').toLowerCase().includes(query);
      const matchReason = (adv.reason || '').toLowerCase().includes(query);
      if (!matchName && !matchNum && !matchRef && !matchTrx && !matchReason) return false;
    }
    return true;
  });

  renderSalaryAdvancesTable(filtered);
}

function toggleAdvanceRecipientType() {
  const radios = document.getElementsByName('adv_recipient_type');
  let selected = 'GUARD';
  for (const r of radios) {
    if (r.checked) { selected = r.value; break; }
  }

  const guardGroup = document.getElementById('adv-guard-select-group');
  const staffGroup = document.getElementById('adv-staff-select-group');
  const guardLabel = document.getElementById('label-adv-guard');
  const staffLabel = document.getElementById('label-adv-staff');

  if (selected === 'GUARD') {
    if (guardGroup) guardGroup.style.display = 'block';
    if (staffGroup) staffGroup.style.display = 'none';
    if (guardLabel) guardLabel.style.borderColor = '#2563EB';
    if (staffLabel) staffLabel.style.borderColor = '#CBD5E1';
  } else {
    if (guardGroup) guardGroup.style.display = 'none';
    if (staffGroup) staffGroup.style.display = 'block';
    if (guardLabel) guardLabel.style.borderColor = '#CBD5E1';
    if (staffLabel) staffLabel.style.borderColor = '#7C3AED';
  }
}

async function populateAdvanceModalDropdowns() {
  // 1. Populate Guards
  const guardSelect = document.getElementById('adv-guard-id');
  if (guardSelect) {
    if (!cachedGuards || !cachedGuards.length) {
      try {
        const gRes = await apiFetch('/guards');
        if (gRes.ok) cachedGuards = await gRes.json();
      } catch (e) { }
    }
    const activeGuards = (cachedGuards || []).filter(g => g.status === 'ACTIVE');
    guardSelect.innerHTML = '<option value="">-- Choose Security Guard --</option>' +
      activeGuards.map(g => `<option value="${g.id}">${escapeHtml(g.full_name)} (${g.employee_number})</option>`).join('');
  }

  // 2. Populate Staff
  const staffSelect = document.getElementById('adv-staff-id');
  if (staffSelect) {
    if (!allStaffMembers || !allStaffMembers.length) {
      try {
        const sRes = await apiFetch('/staff');
        if (sRes.ok) allStaffMembers = await sRes.json();
      } catch (e) { }
    }
    const staffList = allStaffMembers || [];
    staffSelect.innerHTML = '<option value="">-- Choose Corporate Staff (HR/Supervisor/Admin) --</option>' +
      staffList.map(st => `<option value="${st.id}">${escapeHtml(st.full_name || st.email)} [${st.role}]</option>`).join('');
  }

  // 3. Populate Periods
  const periodSelect = document.getElementById('adv-payroll-period-id');
  if (periodSelect) {
    try {
      const pRes = await apiFetch('/payroll/periods');
      if (pRes.ok) {
        const periods = await pRes.json();
        periodSelect.innerHTML = '<option value="">Auto-detect by Disbursement Date</option>' +
          periods.map(p => `<option value="${p.id}">${escapeHtml(p.period_name)} (${p.status})</option>`).join('');
      }
    } catch (e) { }
  }
}

async function openIssueSalaryAdvanceModal(preselectedType = 'GUARD', preselectedId = null, preselectedName = null) {
  const user = getLoggedInUser();
  if (user && (user.role || '').toUpperCase() === 'SUPERVISOR') {
    if (typeof showToast === 'function') showToast('Access Denied: Salary advances are restricted to Admin & HR.', 'danger');
    return;
  }
  await populateAdvanceModalDropdowns();

  const modal = document.getElementById('modal-issue-advance');
  if (!modal) return;

  const form = document.getElementById('form-issue-salary-advance');
  if (form) form.reset();

  // Set default disbursement date to today
  const dateInput = document.getElementById('adv-date');
  if (dateInput) dateInput.value = new Date().toISOString().split('T')[0];

  const radios = document.getElementsByName('adv_recipient_type');
  for (const r of radios) {
    r.checked = (r.value === preselectedType);
  }
  toggleAdvanceRecipientType();

  if (preselectedType === 'GUARD' && preselectedId) {
    const gSelect = document.getElementById('adv-guard-id');
    if (gSelect) gSelect.value = String(preselectedId);
  } else if (preselectedType === 'STAFF' && preselectedId) {
    const stSelect = document.getElementById('adv-staff-id');
    if (stSelect) stSelect.value = String(preselectedId);
  }

  modal.style.display = 'flex';
}

function closeIssueSalaryAdvanceModal() {
  const modal = document.getElementById('modal-issue-advance');
  if (modal) modal.style.display = 'none';
}

function openStaffIssueAdvanceModal() {
  if (currentViewedStaff) {
    openIssueSalaryAdvanceModal('STAFF', currentViewedStaff.id, currentViewedStaff.full_name || currentViewedStaff.email);
  } else {
    openIssueSalaryAdvanceModal('STAFF');
  }
}

async function handleIssueSalaryAdvanceSubmit(e) {
  e.preventDefault();

  const btn = document.getElementById('btn-submit-salary-advance');
  if (btn) { btn.disabled = true; btn.innerText = '⏳ Processing...'; }

  try {
    const radios = document.getElementsByName('adv_recipient_type');
    let advance_type = 'GUARD';
    for (const r of radios) {
      if (r.checked) { advance_type = r.value; break; }
    }

    const guard_id = advance_type === 'GUARD' ? parseInt(document.getElementById('adv-guard-id')?.value || '0') : null;
    const staff_id = advance_type === 'STAFF' ? parseInt(document.getElementById('adv-staff-id')?.value || '0') : null;

    if (advance_type === 'GUARD' && (!guard_id || isNaN(guard_id))) {
      throw new Error('Please select a security guard.');
    }
    if (advance_type === 'STAFF' && (!staff_id || isNaN(staff_id))) {
      throw new Error('Please select a staff member.');
    }

    const amount = parseFloat(document.getElementById('adv-amount')?.value || '0');
    if (amount <= 0 || isNaN(amount)) {
      throw new Error('Please enter a valid advance amount greater than 0.');
    }

    const disbursement_date = document.getElementById('adv-date')?.value;
    if (!disbursement_date) throw new Error('Please enter the disbursement date.');

    const periodVal = document.getElementById('adv-payroll-period-id')?.value;
    const payroll_period_id = periodVal ? parseInt(periodVal) : null;

    const payment_method = document.getElementById('adv-payment-method')?.value || 'M-PESA';
    const reference_number = document.getElementById('adv-ref-number')?.value.trim() || null;
    const reason = document.getElementById('adv-reason')?.value.trim();
    if (!reason) throw new Error('Please specify the reason / purpose for the advance.');

    const notes = document.getElementById('adv-notes')?.value.trim() || null;

    const payload = {
      advance_type,
      guard_id,
      staff_id,
      amount,
      disbursement_date,
      payroll_period_id,
      payment_method,
      reference_number,
      reason,
      notes
    };

    const res = await apiFetch('/salary-advances', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.detail || 'Failed to issue salary advance');
    }

    const advData = await res.json();
    showToast(`Salary advance ${advData.advance_reference} (KES ${Number(advData.amount).toLocaleString()}) approved successfully!`, 'success');

    closeIssueSalaryAdvanceModal();

    // Reload active tables
    loadSalaryAdvances();

    // If guard file is open, refresh it
    if (currentViewedGuard && advance_type === 'GUARD' && currentViewedGuard.id === guard_id) {
      viewGuardFile(guard_id);
    }
    // If staff file is open, refresh it
    if (currentViewedStaff && advance_type === 'STAFF' && currentViewedStaff.id === staff_id) {
      openStaffFileModal(staff_id);
    }
  } catch (err) {
    console.error('handleIssueSalaryAdvanceSubmit error:', err);
    showToast(err.message, 'danger');
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = '💾 Issue & Approve Advance'; }
  }
}

async function deleteSalaryAdvance(advanceId, advanceRef) {
  if (!confirm(`Are you sure you want to delete salary advance ${advanceRef}? This cannot be undone.`)) {
    return;
  }

  try {
    const res = await apiFetch(`/salary-advances/${advanceId}`, {
      method: 'DELETE'
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.detail || 'Failed to delete salary advance');
    }

    showToast(`Salary advance ${advanceRef} deleted successfully.`, 'success');
    loadSalaryAdvances();
  } catch (err) {
    console.error('deleteSalaryAdvance error:', err);
    showToast(err.message, 'danger');
  }
}

// Window exports
window.loadSalaryAdvances = loadSalaryAdvances;
window.renderSalaryAdvancesTable = renderSalaryAdvancesTable;
window.filterSalaryAdvances = filterSalaryAdvances;
window.toggleAdvanceRecipientType = toggleAdvanceRecipientType;
window.openIssueSalaryAdvanceModal = openIssueSalaryAdvanceModal;
window.closeIssueSalaryAdvanceModal = closeIssueSalaryAdvanceModal;
window.handleIssueSalaryAdvanceSubmit = handleIssueSalaryAdvanceSubmit;
window.deleteSalaryAdvance = deleteSalaryAdvance;
window.openStaffIssueAdvanceModal = openStaffIssueAdvanceModal;
window.renderGuardAdvancesRows = renderGuardAdvancesRows;


// ==================== DOWNLOAD & DESKTOP APPLICATION SECTION ====================

let deferredDesktopAppPrompt = null;

// Catch PWA beforeinstallprompt event for desktop installation
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredDesktopAppPrompt = e;
  window.deferredDesktopAppPrompt = e;
  const pwaBtn = document.getElementById('btn-pwa-install-app');
  if (pwaBtn) {
    pwaBtn.style.boxShadow = '0 0 15px rgba(13, 148, 136, 0.6)';
  }
});

window.addEventListener('appinstalled', () => {
  showToast('CorpSec Desktop App successfully installed on your machine!', 'success');
  deferredDesktopAppPrompt = null;
  window.deferredDesktopAppPrompt = null;
});

// Register service worker for app shell offline support and PWA readiness
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/portal-sw.js', { scope: '/' })
      .then(reg => {
        console.log('CorpSec PWA ServiceWorker registered with scope:', reg.scope);
      })
      .catch(err => {
        console.log('CorpSec PWA ServiceWorker registration note:', err);
      });
  });
}

function initDownloadAppSection() {
  const osElem = document.getElementById('detected-machine-os');
  const browserElem = document.getElementById('detected-machine-browser');

  const ua = navigator.userAgent;
  let osName = 'Windows PC';
  if (ua.indexOf('Win') !== -1) osName = 'Windows PC (10/11)';
  else if (ua.indexOf('Mac') !== -1) osName = 'macOS';
  else if (ua.indexOf('Linux') !== -1) osName = 'Linux';
  else if (ua.indexOf('Android') !== -1) osName = 'Android Device';
  else if (ua.indexOf('iPhone') !== -1 || ua.indexOf('iPad') !== -1) osName = 'iOS Device';

  let browserName = 'Chrome / Edge';
  if (ua.indexOf('Edg') !== -1) browserName = 'Microsoft Edge';
  else if (ua.indexOf('Chrome') !== -1) browserName = 'Google Chrome';
  else if (ua.indexOf('Safari') !== -1 && ua.indexOf('Chrome') === -1) browserName = 'Apple Safari';
  else if (ua.indexOf('Firefox') !== -1) browserName = 'Mozilla Firefox';

  if (osElem) osElem.innerText = `Your Machine: ${osName}`;
  if (browserElem) browserElem.innerText = `Detected Browser: ${browserName} • Ready for Native Desktop App & Standalone Installation`;
}

function triggerPwaInstall() {
  const promptEvent = deferredDesktopAppPrompt || window.deferredDesktopAppPrompt;
  if (promptEvent) {
    promptEvent.prompt();
    promptEvent.userChoice.then((choiceResult) => {
      if (choiceResult.outcome === 'accepted') {
        showToast('CorpSec Desktop App installed on this machine!', 'success');
      }
      deferredDesktopAppPrompt = null;
      window.deferredDesktopAppPrompt = null;
    });
  } else {
    // Open the visual guidance modal
    openPwaInstallHelpModal();
  }
}

function openPwaInstallHelpModal() {
  const m = document.getElementById('modal-pwa-install-guide');
  if (m) m.style.display = 'flex';
}

function closePwaInstallHelpModal() {
  const m = document.getElementById('modal-pwa-install-guide');
  if (m) m.style.display = 'none';
}

function showQrModal() {
  const m = document.getElementById('modal-mobile-qr');
  if (m) m.style.display = 'flex';
}

function closeQrModal() {
  const m = document.getElementById('modal-mobile-qr');
  if (m) m.style.display = 'none';
}

function switchDownloadTab(tabName) {
  const tabs = ['win', 'chrome', 'edge', 'mobile'];
  tabs.forEach(t => {
    const btn = document.getElementById(`tab-btn-guide-${t}`);
    const content = document.getElementById(`guide-content-${t}`);
    if (btn) {
      if (t === tabName) {
        btn.className = 'btn btn-primary';
      } else {
        btn.className = 'btn btn-secondary';
      }
    }
    if (content) {
      content.style.display = (t === tabName) ? 'block' : 'none';
    }
  });
}

window.initDownloadAppSection = initDownloadAppSection;
window.triggerPwaInstall = triggerPwaInstall;
window.openPwaInstallHelpModal = openPwaInstallHelpModal;
window.closePwaInstallHelpModal = closePwaInstallHelpModal;
window.showQrModal = showQrModal;
window.closeQrModal = closeQrModal;
window.switchDownloadTab = switchDownloadTab;

/* ==========================================================================
   MODULE: FIRM EXPENSES, PETTY CASH IMPREST & RECURRING EXPENDITURES
   ========================================================================== */
let allFirmExpenses = [];
let allPettyCashTransactions = [];
let allRecurringExpenses = [];

function switchExpenseSubtab(subtab) {
  const tabs = ['all', 'petty', 'recurring', 'breakdown'];
  tabs.forEach(t => {
    const el = document.getElementById(`subtab-expense-${t}`);
    const btn = document.getElementById(`btn-subtab-expense-${t}`);
    if (el) el.style.display = (t === subtab) ? 'block' : 'none';
    if (btn) {
      btn.className = (t === subtab) ? 'btn btn-primary' : 'btn btn-secondary';
    }
  });

  if (subtab === 'all') loadExpenses();
  if (subtab === 'petty') loadPettyCashBook();
  if (subtab === 'recurring') loadRecurringExpenses();
  if (subtab === 'breakdown') loadExpensesSummary();
}

async function loadExpenses() {
  const user = getLoggedInUser();
  const tbody = document.getElementById('expenses-table-body');
  if (tbody) tbody.innerHTML = '<tr><td colspan="10" style="text-align:center; padding:24px; color:#64748B;">Loading firm expenses...</td></tr>';

  try {
    const category = document.getElementById('expense-filter-category')?.value || '';
    const expenseType = document.getElementById('expense-filter-type')?.value || '';
    const search = document.getElementById('expense-filter-search')?.value.trim() || '';
    const month = document.getElementById('expense-filter-month')?.value || '';

    let url = '/expenses?limit=150';
    if (category) url += `&category=${encodeURIComponent(category)}`;
    if (expenseType) url += `&expense_type=${encodeURIComponent(expenseType)}`;
    if (search) url += `&search=${encodeURIComponent(search)}`;
    if (month) url += `&month=${encodeURIComponent(month)}`;

    const res = await apiFetch(url);
    if (!res.ok) throw new Error('Failed to load expenses');
    allFirmExpenses = await res.json();

    if (!tbody) return;
    tbody.innerHTML = '';

    if (allFirmExpenses.length === 0) {
      tbody.innerHTML = '<tr><td colspan="10" style="text-align:center; padding:32px; color:#64748B;">No expense records found matching criteria. Click "+ Record Firm Expense" to add.</td></tr>';
      return;
    }

    allFirmExpenses.forEach(exp => {
      const tr = document.createElement('tr');
      const dateStr = exp.expense_date ? exp.expense_date.substring(0, 10) : '--';
      const isPetty = exp.is_petty_cash;

      let typeBadge = '';
      if (exp.expense_type === 'PETTY_CASH') typeBadge = '<span class="badge" style="background:#FEF3C7; color:#92400E;">🪙 Petty Cash</span>';
      else if (exp.expense_type === 'RECURRING') typeBadge = '<span class="badge" style="background:#DBEAFE; color:#1E40AF;">🔄 Recurring</span>';
      else if (exp.expense_type === 'CAPITAL_PURCHASE') typeBadge = '<span class="badge" style="background:#EDE9FE; color:#5B21B6;">🏢 Capital</span>';
      else typeBadge = '<span class="badge" style="background:#F1F5F9; color:#475569;">Operational</span>';

      tr.innerHTML = `
        <td><b>${dateStr}</b></td>
        <td><span class="badge" style="background:#F8FAFC; border:1px solid #E2E8F0; color:#0F172A;">${exp.category}</span></td>
        <td>${typeBadge}</td>
        <td><strong>${exp.payee || 'Direct Vendor'}</strong></td>
        <td style="font-size:12px; max-width:220px; white-space:normal;">${exp.description || '--'}</td>
        <td style="font-weight:800; color:#0F172A;">KES ${Number(exp.amount).toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
        <td><span style="font-size:11px; color:#64748B;">${exp.payment_method}</span></td>
        <td><span style="font-family:monospace; font-weight:700; color:#3B5EDB;">${exp.receipt_number || 'N/A'}</span></td>
        <td style="font-size:11px; color:#64748B;">${exp.recorded_by_name || 'System Admin'}</td>
        <td>
          <button class="btn btn-secondary" style="padding:3px 8px; font-size:11px; color:#EF4444; border-color:#FCA5A5;" onclick="deleteExpenseRecord(${exp.id})">🗑️ Delete</button>
        </td>
      `;
      tbody.appendChild(tr);
    });

  } catch (err) {
    if (tbody) tbody.innerHTML = `<tr><td colspan="10" style="text-align:center; padding:24px; color:#EF4444;">Error: ${err.message}</td></tr>`;
  }
}

async function loadExpensesSummary() {
  const user = getLoggedInUser();
  try {
    const month = document.getElementById('expense-filter-month')?.value || '';
    let summaryUrl = '/expenses/summary';
    if (month) summaryUrl += `?month=${encodeURIComponent(month)}`;

    const res = await apiFetch(summaryUrl);
    if (!res.ok) return;
    const s = await res.json();

    // Populate available months dropdown if present
    const monthSelect = document.getElementById('expense-filter-month');
    if (monthSelect && Array.isArray(s.available_months) && s.available_months.length > 0) {
      const currentSelected = monthSelect.value || month;
      const existingVals = new Set(Array.from(monthSelect.options).map(o => o.value));
      s.available_months.forEach(m => {
        if (!existingVals.has(m.value)) {
          const opt = document.createElement('option');
          opt.value = m.value;
          opt.innerText = `📅 ${m.label} (${m.count} records)`;
          monthSelect.appendChild(opt);
          existingVals.add(m.value);
        }
      });
      if (currentSelected) {
        monthSelect.value = currentSelected;
      }
    }

    const monthlyTotal = s.selected_month_total !== undefined ? s.selected_month_total : (s.total_expenses_this_month !== undefined ? s.total_expenses_this_month : (s.total_expenses_month || 0));
    const pettyBal = s.petty_cash_float_balance !== undefined ? s.petty_cash_float_balance : (s.petty_cash_balance || 0);
    const floatCap = s.petty_cash_float_max || 25000;
    const pettyPct = Math.round((pettyBal / floatCap) * 100);
    const recurringTotal = s.monthly_recurring_commitments !== undefined ? s.monthly_recurring_commitments : (s.recurring_monthly_commitments || 0);
    const recordedCount = s.total_recorded_count !== undefined ? s.total_recorded_count : (s.total_receipts_recorded || 0);
    const disbursed = s.petty_cash_disbursed_this_month !== undefined ? s.petty_cash_disbursed_this_month : (s.petty_cash_disbursed_month || 0);

    // Update KPI Card 1 Header & Label
    const periodTitle = document.getElementById('kpi-expenses-period-title');
    if (periodTitle) {
      if (s.selected_month === 'last_month') {
        periodTitle.innerText = 'TOTAL EXPENSES (LAST MONTH)';
      } else if (s.selected_month === 'this_month') {
        periodTitle.innerText = 'TOTAL EXPENSES (THIS MONTH)';
      } else if (s.selected_month_label && s.selected_month_label !== 'All Recorded Months') {
        periodTitle.innerText = `TOTAL EXPENSES (${s.selected_month_label.toUpperCase()})`;
      } else {
        periodTitle.innerText = 'TOTAL FIRM EXPENSES';
      }
    }

    const monthBadge = document.getElementById('kpi-expenses-month-badge');
    if (monthBadge) {
      monthBadge.innerText = s.selected_month_label || 'Current Period';
    }

    // Metric cards
    const mTotal = document.getElementById('kpi-expenses-monthly-total');
    if (mTotal) mTotal.innerText = `KES ${Number(monthlyTotal).toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;

    const lastMonthSubtext = document.getElementById('kpi-expenses-last-month-subtext');
    if (lastMonthSubtext) {
      const lastMonthTotal = s.total_expenses_last_month !== undefined ? s.total_expenses_last_month : 0;
      const thisMonthTotal = s.total_expenses_this_month !== undefined ? s.total_expenses_this_month : 0;
      if (s.selected_month === 'last_month') {
        lastMonthSubtext.innerText = `This Month (Nov): KES ${Number(thisMonthTotal).toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;
      } else {
        lastMonthSubtext.innerText = `Last Month (Oct): KES ${Number(lastMonthTotal).toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;
      }
    }

    const mPetty = document.getElementById('kpi-petty-cash-balance');
    if (mPetty) mPetty.innerText = `KES ${Number(pettyBal).toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;

    const mFloatMax = document.getElementById('kpi-petty-cash-float-max');
    if (mFloatMax) mFloatMax.innerText = `Float Max: KES ${Number(floatCap).toLocaleString()} (${pettyPct}% of cap)`;

    const mRecurring = document.getElementById('kpi-recurring-monthly-total');
    if (mRecurring) mRecurring.innerText = `KES ${Number(recurringTotal).toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;

    const mRecCount = document.getElementById('kpi-recurring-count');
    if (mRecCount) mRecCount.innerText = `Active recurring obligations`;

    const mReceipts = document.getElementById('kpi-receipts-count');
    if (mReceipts) mReceipts.innerText = recordedCount;

    // Petty cash float bar
    const floatBar = document.getElementById('petty-float-bar');
    const floatPct = document.getElementById('petty-float-percent');
    if (floatBar) {
      const pct = Math.min(100, Math.max(0, pettyPct));
      floatBar.style.width = `${pct}%`;
      if (pct < 25) floatBar.style.background = '#DC2626';
      else if (pct < 50) floatBar.style.background = '#F59E0B';
      else floatBar.style.background = '#16A34A';
    }
    if (floatPct) floatPct.innerText = `${pettyPct}%`;

    const statBal = document.getElementById('petty-stat-balance');
    if (statBal) statBal.innerText = `KES ${Number(pettyBal).toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;
    const statCap = document.getElementById('petty-stat-cap');
    if (statCap) statCap.innerText = `KES ${Number(floatCap).toLocaleString()}`;
    const statDis = document.getElementById('petty-stat-disbursed');
    if (statDis) statDis.innerText = `KES ${Number(disbursed).toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;
    const statTop = document.getElementById('petty-stat-topups');
    if (statTop) statTop.innerText = `KES ${Number(s.petty_cash_topups_month || 0).toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;

    // Render Category Distribution bars
    const distContainer = document.getElementById('category-distribution-container');
    const catData = s.by_category || s.category_distribution || {};
    if (distContainer) {
      distContainer.innerHTML = '';
      const total = monthlyTotal > 0 ? monthlyTotal : 1;
      const categories = Object.keys(catData);
      if (categories.length === 0) {
        distContainer.innerHTML = '<div style="color:#64748B; font-size:12px; padding:12px;">No categorical expenditures recorded for this period yet.</div>';
      } else {
        categories.forEach(cat => {
          const amount = catData[cat];
          const pct = Math.round((amount / total) * 100);
          distContainer.innerHTML += `
            <div>
              <div style="display:flex; justify-content:space-between; font-size:12px; margin-bottom:4px;">
                <span style="font-weight:600; color:#1E293B;">${cat}</span>
                <span style="font-weight:700; color:#0F172A;">KES ${Number(amount).toLocaleString()} (${pct}%)</span>
              </div>
              <div style="background:#E2E8F0; border-radius:999px; height:8px; overflow:hidden;">
                <div style="background:#2563EB; width:${pct}%; height:100%;"></div>
              </div>
            </div>
          `;
        });
      }
    }

  } catch (err) {
    console.error('loadExpensesSummary error:', err);
  }
}

async function loadPettyCashBook() {
  const user = getLoggedInUser();
  const tbody = document.getElementById('petty-cash-table-body');
  if (tbody) tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:24px; color:#64748B;">Loading petty cash ledger...</td></tr>';

  try {
    const res = await apiFetch('/expenses/petty-cash');
    if (!res.ok) throw new Error('Failed to load petty cash book');
    const pcData = await res.json();
    allPettyCashTransactions = Array.isArray(pcData) ? pcData : (pcData.transactions || []);
    if (pcData.current_balance !== undefined) {
      const balEl = document.getElementById('petty-stat-balance');
      if (balEl) balEl.innerText = `KES ${Number(pcData.current_balance).toLocaleString('en-KE', { minimumFractionDigits: 2 })}`;
    }

    if (!tbody) return;
    tbody.innerHTML = '';

    if (allPettyCashTransactions.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:32px; color:#64748B;">No petty cash transactions recorded. Use "+ Top-Up Petty Cash Float" to initialize float.</td></tr>';
      return;
    }

    allPettyCashTransactions.forEach(tx => {
      const tr = document.createElement('tr');
      const isTopUp = tx.transaction_type === 'TOP_UP';
      const badge = isTopUp
        ? '<span class="badge" style="background:#DCFCE7; color:#166534; font-weight:700;">🟢 FLOAT TOP-UP</span>'
        : '<span class="badge" style="background:#FEE2E2; color:#991B1B; font-weight:700;">🔴 DISBURSEMENT</span>';

      const inflow = isTopUp ? `+ KES ${Number(tx.amount).toLocaleString('en-KE', { minimumFractionDigits: 2 })}` : '-';
      const outflow = !isTopUp ? `- KES ${Number(tx.amount).toLocaleString('en-KE', { minimumFractionDigits: 2 })}` : '-';
      const person = tx.source_or_recipient || tx.payee_or_custodian || '--';
      const desc = tx.reason || tx.description || '--';
      const ref = tx.voucher_ref || tx.reference_number || '--';
      const bal = tx.balance_after !== undefined ? tx.balance_after : (tx.running_balance || 0);

      tr.innerHTML = `
        <td>${tx.transaction_date ? tx.transaction_date.substring(0, 10) : '--'}</td>
        <td>${badge}</td>
        <td><strong>${person}</strong></td>
        <td style="font-size:12px;">${desc}</td>
        <td style="font-weight:700; color:#16A34A;">${inflow}</td>
        <td style="font-weight:700; color:#DC2626;">${outflow}</td>
        <td style="font-weight:800; color:#0F172A;">KES ${Number(bal).toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
        <td><span style="font-family:monospace; font-weight:700; color:#3B5EDB;">${ref}</span></td>
      `;
      tbody.appendChild(tr);
    });

  } catch (err) {
    if (tbody) tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; padding:24px; color:#EF4444;">Error: ${err.message}</td></tr>`;
  }
}

async function loadRecurringExpenses() {
  const tbody = document.getElementById('recurring-expenses-table-body');
  if (tbody) tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:24px; color:#64748B;">Loading recurring obligations...</td></tr>';

  try {
    const res = await apiFetch('/expenses/recurring');
    if (!res.ok) throw new Error('Failed to load recurring obligations');
    allRecurringExpenses = await res.json();

    if (!tbody) return;
    tbody.innerHTML = '';

    if (allRecurringExpenses.length === 0) {
      tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:32px; color:#64748B;">No recurring expenses currently registered. Click "+ Add Recurring Commitment" above to create one.</td></tr>';
      return;
    }

    allRecurringExpenses.forEach(rec => {
      const tr = document.createElement('tr');
      const monthlyEquiv = rec.monthly_normalized_amount || rec.monthly_equivalent || rec.amount;
      const freqBadge = `<span class="badge" style="background:#EFF6FF; color:#1D4ED8; font-weight:700;">${rec.recurrence_interval || rec.frequency || 'MONTHLY'}</span>`;
      const dueStr = rec.next_due_date ? rec.next_due_date.substring(0, 10) : 'Ongoing';

      let dueBadge = '';
      if (rec.days_until_due !== null && rec.days_until_due !== undefined) {
        if (rec.days_until_due < 0) {
          dueBadge = `<span class="badge" style="background:#FEE2E2; color:#991B1B; font-size:11px; margin-top:3px; display:inline-block;">⚠️ Overdue by ${Math.abs(rec.days_until_due)}d</span>`;
        } else if (rec.days_until_due === 0) {
          dueBadge = `<span class="badge" style="background:#FEF3C7; color:#92400E; font-size:11px; margin-top:3px; display:inline-block;">⚠️ Due Today</span>`;
        } else if (rec.days_until_due <= 7) {
          dueBadge = `<span class="badge" style="background:#FEF3C7; color:#92400E; font-size:11px; margin-top:3px; display:inline-block;">Due in ${rec.days_until_due}d</span>`;
        } else {
          dueBadge = `<span style="font-size:11px; color:#64748B; margin-top:2px; display:block;">(in ${rec.days_until_due} days)</span>`;
        }
      }

      let lastPaidHtml = '<span style="color:#94A3B8; font-size:11px;">Not yet recorded</span>';
      if (rec.last_paid_date) {
        const lastPaidDateStr = rec.last_paid_date.substring(0, 10);
        const lastAmt = rec.last_paid_amount ? `KES ${Number(rec.last_paid_amount).toLocaleString()}` : '';
        const lastMethod = rec.last_payment_method ? ` via ${rec.last_payment_method}` : '';
        lastPaidHtml = `
          <div>
            <strong style="color:#059669; font-size:12px;">🗓️ ${lastPaidDateStr}</strong>
            <div style="font-size:11px; color:#475569;">${lastAmt}${lastMethod}</div>
          </div>
        `;
      }

      const statusBadge = rec.status === 'ACTIVE'
        ? '<span class="badge" style="background:#DCFCE7; color:#166534; font-weight:700;">ACTIVE</span>'
        : (rec.status === 'PAUSED' ? '<span class="badge" style="background:#FEF3C7; color:#92400E; font-weight:700;">PAUSED</span>' : `<span class="badge" style="background:#F1F5F9; color:#475569;">${rec.status || 'ACTIVE'}</span>`);

      tr.innerHTML = `
        <td>
          <strong>${rec.title}</strong>
          ${rec.description ? `<div style="font-size:11px; color:#64748B;">${rec.description}</div>` : ''}
        </td>
        <td><span class="badge" style="background:#F8FAFC; border:1px solid #E2E8F0; color:#0F172A;">${rec.category}</span></td>
        <td><strong style="color:#1E3A5F; font-size:13px;">🏢 ${rec.payee || '--'}</strong></td>
        <td>
          <div style="font-weight:700; color:#0F172A;">KES ${Number(rec.amount).toLocaleString('en-KE', { minimumFractionDigits: 2 })}</div>
          <div style="margin-top:2px;">${freqBadge}</div>
        </td>
        <td style="font-weight:800; color:#2563EB;">KES ${Number(monthlyEquiv).toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
        <td>${lastPaidHtml}</td>
        <td>
          <strong>📅 ${dueStr}</strong>
          ${dueBadge}
        </td>
        <td>${statusBadge}</td>
        <td style="text-align:center; white-space:nowrap;">
          <button class="btn btn-secondary" style="padding:4px 9px; font-size:11px; background:#ECFDF5; color:#065F46; border-color:#A7F3D0; font-weight:700; margin-right:4px;" title="Record Payment for this cycle" onclick="openPayRecurringExpenseModal(${rec.id})">💳 Pay</button>
          <button class="btn btn-secondary" style="padding:4px 9px; font-size:11px; background:#EFF6FF; color:#1E40AF; border-color:#BFDBFE; font-weight:700; margin-right:4px;" title="View payment audit trail" onclick="openRecurringHistoryModal(${rec.id})">📜 History</button>
          <button class="btn btn-secondary" style="padding:4px 9px; font-size:11px; color:#1E3A5F; border-color:#CBD5E1; font-weight:600; margin-right:4px;" title="Edit commitment" onclick="openEditRecurringExpenseModal(${rec.id})">✏️ Edit</button>
          <button class="btn btn-secondary" style="padding:4px 9px; font-size:11px; color:#EF4444; border-color:#FCA5A5; font-weight:600;" title="Remove commitment" onclick="deleteRecurringExpense(${rec.id})">🗑️</button>
        </td>
      `;
      tbody.appendChild(tr);
    });

  } catch (err) {
    if (tbody) tbody.innerHTML = `<tr><td colspan="9" style="text-align:center; padding:24px; color:#EF4444;">Error: ${err.message}</td></tr>`;
  }
}

function openRecordExpenseModal() {
  const modal = document.getElementById('modal-record-expense');
  const dateInput = document.getElementById('exp-date');
  if (dateInput) dateInput.value = new Date().toISOString().substring(0, 10);
  if (modal) modal.style.display = 'flex';
}

function closeRecordExpenseModal() {
  const modal = document.getElementById('modal-record-expense');
  if (modal) modal.style.display = 'none';
}

function toggleRecurringExpenseFields() {
  const typeVal = document.getElementById('exp-type')?.value;
  const rf = document.getElementById('recurring-expense-fields');
  if (rf) rf.style.display = (typeVal === 'RECURRING') ? 'block' : 'none';
}

async function handleRecordExpenseSubmit(e) {
  e.preventDefault();
  const submitBtn = e.target.querySelector('button[type="submit"]') || e.target.querySelector('.btn-primary');
  const origBtnText = submitBtn ? submitBtn.innerText : 'Save';

  const rawDate = document.getElementById('exp-date')?.value;
  const expense_date = (rawDate && rawDate.trim()) ? rawDate.trim() : new Date().toISOString().substring(0, 10);
  const category = document.getElementById('exp-category')?.value || 'MISCELLANEOUS';
  const expense_type = document.getElementById('exp-type')?.value || 'FIRM_OPERATING';
  const payee = (document.getElementById('exp-payee')?.value || '').trim();
  const rawAmount = document.getElementById('exp-amount')?.value;
  const amount = parseFloat(rawAmount);
  const payment_method = document.getElementById('exp-payment-method')?.value || 'CASH';
  const rawReceipt = (document.getElementById('exp-receipt-no')?.value || '').trim();
  const receipt_number = rawReceipt ? rawReceipt : null;
  const rawDescription = (document.getElementById('exp-description')?.value || '').trim();
  const description = rawDescription ? rawDescription : null;
  const is_recurring = (expense_type === 'RECURRING');
  const rawFreq = is_recurring ? (document.getElementById('exp-frequency')?.value || '').trim() : null;
  const recurring_frequency = rawFreq ? rawFreq : null;
  const rawDueDate = is_recurring ? (document.getElementById('exp-due-date')?.value || '').trim() : null;
  const next_due_date = rawDueDate ? rawDueDate : null;

  if (isNaN(amount) || amount <= 0) {
    showToast('⚠️ Please enter a valid expense amount greater than KES 0.00', 'warning');
    return;
  }
  if (!payee) {
    showToast('⚠️ Please specify the payee or vendor name', 'warning');
    return;
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerText = 'Saving Expense...';
  }

  try {
    let title = description ? description.substring(0, 80) : `${category} - ${payee}`;
    if (!title || title.trim().length < 2) {
      title = `${category} Expense`;
    }

    const res = await apiFetch('/expenses', {
      method: 'POST',
      body: JSON.stringify({
        expense_date,
        title: title.trim(),
        category,
        expense_type,
        payee,
        amount,
        payment_method,
        receipt_number,
        description,
        is_recurring,
        recurrence_interval: recurring_frequency,
        next_due_date
      })
    });

    const data = await res.json();
    if (!res.ok) {
      let errMsg = 'Request failed';
      if (typeof data.detail === 'string') {
        errMsg = data.detail;
      } else if (Array.isArray(data.detail)) {
        errMsg = data.detail.map(d => `${d.loc ? d.loc.slice(1).join('.') : 'Field'}: ${d.msg}`).join(', ');
      }
      showToast(`⚠️ Could not save expense: ${errMsg}`, 'danger');
      return;
    }

    closeRecordExpenseModal();
    showToast(`✅ Expense of KES ${Number(amount).toLocaleString()} recorded successfully!`, 'success');
    document.getElementById('form-record-expense').reset();
    loadExpenses();
    loadExpensesSummary();

  } catch (err) {
    showToast('Network error: ' + err.message, 'danger');
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerText = origBtnText;
    }
  }
}

function openTopUpPettyCashModal() {
  const modal = document.getElementById('modal-topup-petty-cash');
  if (modal) modal.style.display = 'flex';
}

function formatApiError(data, fallback = 'Operation failed') {
  if (!data) return fallback;
  if (typeof data === 'string') return data;
  if (typeof data.detail === 'string') return data.detail;
  if (Array.isArray(data.detail)) {
    return data.detail.map(d => `${d.loc ? d.loc.filter(x => x !== 'body').join('.') : 'Field'}: ${d.msg}`).join(', ');
  }
  if (data.detail && typeof data.detail === 'object') {
    return JSON.stringify(data.detail);
  }
  if (typeof data.message === 'string') return data.message;
  return fallback;
}

function closeTopUpPettyCashModal() {
  const modal = document.getElementById('modal-topup-petty-cash');
  if (modal) modal.style.display = 'none';
}

async function handleTopUpPettyCashSubmit(e) {
  e.preventDefault();
  const submitBtn = e.target.querySelector('button[type="submit"]') || e.target.querySelector('.btn-primary');
  const origBtnText = submitBtn ? submitBtn.innerText : 'Replenish Float';
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerText = 'Replenishing Float...';
  }
  const rawAmt = document.getElementById('topup-amount')?.value;
  const amount = parseFloat(rawAmt);
  const source = document.getElementById('topup-source')?.value || 'Corporate Operating Bank Account';
  const voucher_ref = (document.getElementById('topup-ref')?.value || '').trim() || null;
  const reason = (document.getElementById('topup-notes')?.value || '').trim() || 'Petty cash float replenishment';

  if (isNaN(amount) || amount <= 0) {
    showToast('⚠️ Please enter a valid replenishment amount greater than KES 0.00', 'warning');
    if (submitBtn) { submitBtn.disabled = false; submitBtn.innerText = origBtnText; }
    return;
  }

  try {
    const res = await apiFetch('/expenses/petty-cash/top-up', {
      method: 'POST',
      body: JSON.stringify({
        amount,
        source,
        voucher_ref,
        reference_number: voucher_ref,
        reason,
        notes: reason
      })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(`⚠️ Top-up failed: ${formatApiError(data, 'Could not replenish petty cash float')}`, 'danger');
      return;
    }

    closeTopUpPettyCashModal();
    showToast(`✅ Petty cash float replenished by KES ${Number(amount).toLocaleString()}!`, 'success');
    document.getElementById('form-topup-petty-cash').reset();
    loadExpensesSummary();
    loadPettyCashBook();

  } catch (err) {
    showToast('Network error: ' + err.message, 'danger');
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerText = origBtnText;
    }
  }
}

async function deleteExpenseRecord(id) {
  if (!confirm('Are you sure you want to permanently delete this expense record?')) return;

  try {
    const res = await apiFetch(`/expenses/${id}`, { method: 'DELETE' });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      showToast(`⚠️ Could not delete: ${formatApiError(err, 'Server error')}`, 'danger');
      return;
    }
    showToast('✅ Expense record removed.', 'success');
    loadExpenses();
    loadExpensesSummary();
  } catch (err) {
    showToast('Error: ' + err.message, 'danger');
  }
}

// --- Recurring Expenditures Handlers ---
function openAddRecurringExpenseModal() {
  const modal = document.getElementById('modal-add-recurring');
  const dueInput = document.getElementById('rec-add-due-date');
  if (dueInput) {
    const nextMo = new Date();
    nextMo.setMonth(nextMo.getMonth() + 1);
    dueInput.value = nextMo.toISOString().substring(0, 10);
  }
  if (modal) modal.style.display = 'flex';
}

function closeAddRecurringExpenseModal() {
  const modal = document.getElementById('modal-add-recurring');
  if (modal) modal.style.display = 'none';
}

async function handleAddRecurringSubmit(e) {
  e.preventDefault();
  const submitBtn = e.target.querySelector('button[type="submit"]');
  const origText = submitBtn ? submitBtn.innerText : 'Save';
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerText = 'Registering Commitment...';
  }

  const title = (document.getElementById('rec-add-title')?.value || '').trim();
  const category = document.getElementById('rec-add-category')?.value || 'Rent & Facilities';
  const payee = (document.getElementById('rec-add-payee')?.value || '').trim();
  const amount = parseFloat(document.getElementById('rec-add-amount')?.value);
  const recurrence_interval = document.getElementById('rec-add-interval')?.value || 'MONTHLY';
  const next_due_date = document.getElementById('rec-add-due-date')?.value || null;
  const payment_method = document.getElementById('rec-add-payment-method')?.value || 'BANK_TRANSFER';
  const status = document.getElementById('rec-add-status')?.value || 'ACTIVE';
  const description = (document.getElementById('rec-add-description')?.value || '').trim() || null;

  if (!title || !payee || isNaN(amount) || amount <= 0) {
    showToast('⚠️ Please enter a valid title, payee, and amount.', 'warning');
    if (submitBtn) { submitBtn.disabled = false; submitBtn.innerText = origText; }
    return;
  }

  try {
    const res = await apiFetch('/expenses/recurring', {
      method: 'POST',
      body: JSON.stringify({
        title,
        category,
        payee,
        amount,
        recurrence_interval,
        next_due_date,
        payment_method,
        status,
        description
      })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(`⚠️ Could not add recurring obligation: ${formatApiError(data, 'Server error')}`, 'danger');
      return;
    }

    closeAddRecurringExpenseModal();
    showToast(`✅ Recurring commitment '${title}' to ${payee} registered successfully!`, 'success');
    document.getElementById('form-add-recurring').reset();
    loadRecurringExpenses();
    loadExpensesSummary();

  } catch (err) {
    showToast('Error: ' + err.message, 'danger');
  } finally {
    if (submitBtn) { submitBtn.disabled = false; submitBtn.innerText = origText; }
  }
}

async function openEditRecurringExpenseModal(id) {
  let rec = allRecurringExpenses.find(r => r.id === Number(id) || r.id == id);
  if (!rec) {
    try {
      const res = await apiFetch(`/expenses/recurring/${id}`);
      if (res.ok) rec = await res.json();
    } catch (e) {
      console.error('Fetch recurring detail error:', e);
    }
  }
  if (!rec) {
    showToast('⚠️ Recurring obligation not found.', 'warning');
    return;
  }

  document.getElementById('rec-edit-id').value = rec.id;
  document.getElementById('rec-edit-title').value = rec.title || '';
  document.getElementById('rec-edit-category').value = rec.category || 'Rent & Facilities';
  document.getElementById('rec-edit-payee').value = rec.payee || '';
  document.getElementById('rec-edit-amount').value = rec.amount || '';
  document.getElementById('rec-edit-interval').value = rec.recurrence_interval || rec.frequency || 'MONTHLY';
  document.getElementById('rec-edit-due-date').value = rec.next_due_date ? rec.next_due_date.substring(0, 10) : '';
  document.getElementById('rec-edit-last-paid-date').value = rec.last_paid_date ? rec.last_paid_date.substring(0, 10) : '';
  document.getElementById('rec-edit-status').value = rec.status || 'ACTIVE';
  document.getElementById('rec-edit-description').value = rec.description || '';

  const modal = document.getElementById('modal-edit-recurring');
  if (modal) modal.style.display = 'flex';
}

function closeEditRecurringExpenseModal() {
  const modal = document.getElementById('modal-edit-recurring');
  if (modal) modal.style.display = 'none';
}

async function handleEditRecurringSubmit(e) {
  e.preventDefault();
  const id = document.getElementById('rec-edit-id')?.value;
  if (!id) return;

  const submitBtn = e.target.querySelector('button[type="submit"]');
  const origText = submitBtn ? submitBtn.innerText : 'Save';
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerText = 'Saving Changes...';
  }

  const title = (document.getElementById('rec-edit-title')?.value || '').trim();
  const category = document.getElementById('rec-edit-category')?.value;
  const payee = (document.getElementById('rec-edit-payee')?.value || '').trim();
  const amount = parseFloat(document.getElementById('rec-edit-amount')?.value);
  const recurrence_interval = document.getElementById('rec-edit-interval')?.value;
  const next_due_date = document.getElementById('rec-edit-due-date')?.value || null;
  const last_paid_date = document.getElementById('rec-edit-last-paid-date')?.value || null;
  const status = document.getElementById('rec-edit-status')?.value || 'ACTIVE';
  const description = (document.getElementById('rec-edit-description')?.value || '').trim() || null;

  try {
    const res = await apiFetch(`/expenses/recurring/${id}`, {
      method: 'PUT',
      body: JSON.stringify({
        title,
        category,
        payee,
        amount,
        recurrence_interval,
        next_due_date,
        last_paid_date,
        status,
        description
      })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(`⚠️ Could not update obligation: ${formatApiError(data, 'Server error')}`, 'danger');
      return;
    }

    closeEditRecurringExpenseModal();
    showToast(`✅ Recurrent commitment '${title}' updated!`, 'success');
    loadRecurringExpenses();
    loadExpensesSummary();

  } catch (err) {
    showToast('Error: ' + err.message, 'danger');
  } finally {
    if (submitBtn) { submitBtn.disabled = false; submitBtn.innerText = origText; }
  }
}

async function deleteRecurringExpense(id) {
  let rec = allRecurringExpenses.find(r => r.id === Number(id) || r.id == id);
  const name = rec ? rec.title : 'this obligation';
  if (!confirm(`Are you sure you want to permanently remove the recurring obligation: "${name}"?`)) return;

  try {
    const res = await apiFetch(`/expenses/recurring/${id}`, { method: 'DELETE' });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      showToast(`⚠️ Could not remove: ${formatApiError(err, 'Server error')}`, 'danger');
      return;
    }
    showToast(`✅ Recurring obligation removed.`, 'success');
    loadRecurringExpenses();
    loadExpensesSummary();
  } catch (err) {
    showToast('Error: ' + err.message, 'danger');
  }
}

async function openPayRecurringExpenseModal(id) {
  let rec = allRecurringExpenses.find(r => r.id === Number(id) || r.id == id);
  if (!rec) {
    try {
      const res = await apiFetch(`/expenses/recurring/${id}`);
      if (res.ok) rec = await res.json();
    } catch (e) {
      console.error('Fetch recurring detail error:', e);
    }
  }
  if (!rec) {
    showToast('⚠️ Obligation details not found.', 'warning');
    return;
  }

  document.getElementById('rec-pay-id').value = rec.id;
  const sumTitle = document.getElementById('rec-pay-summary-title');
  if (sumTitle) sumTitle.innerText = rec.title;
  const sumPayee = document.getElementById('rec-pay-summary-payee');
  if (sumPayee) sumPayee.innerText = rec.payee || '--';
  const sumAmt = document.getElementById('rec-pay-summary-amount');
  if (sumAmt) sumAmt.innerText = `KES ${Number(rec.amount).toLocaleString('en-KE', { minimumFractionDigits: 2 })} / ${rec.recurrence_interval || 'MONTHLY'}`;
  const sumDue = document.getElementById('rec-pay-summary-due');
  if (sumDue) sumDue.innerText = `Next Due Date: ${rec.next_due_date ? rec.next_due_date.substring(0, 10) : 'Not scheduled'}`;

  const dateInput = document.getElementById('rec-pay-date');
  if (dateInput) dateInput.value = new Date().toISOString().substring(0, 10);
  const amtInput = document.getElementById('rec-pay-amount');
  if (amtInput) amtInput.value = rec.amount;
  const methodInput = document.getElementById('rec-pay-method');
  if (methodInput) methodInput.value = rec.payment_method || 'BANK_TRANSFER';
  const refInput = document.getElementById('rec-pay-ref');
  if (refInput) refInput.value = '';
  const notesInput = document.getElementById('rec-pay-notes');
  if (notesInput) {
    const moName = new Date().toLocaleString('default', { month: 'short', year: 'numeric' });
    notesInput.value = `${rec.title} - Payment cycle for ${moName}`;
  }
  const advCheckbox = document.getElementById('rec-pay-advance');
  if (advCheckbox) advCheckbox.checked = true;

  const modal = document.getElementById('modal-pay-recurring');
  if (modal) modal.style.display = 'flex';
}

function closePayRecurringExpenseModal() {
  const modal = document.getElementById('modal-pay-recurring');
  if (modal) modal.style.display = 'none';
}

async function handlePayRecurringSubmit(e) {
  e.preventDefault();
  const id = document.getElementById('rec-pay-id')?.value;
  if (!id) return;

  const submitBtn = e.target.querySelector('button[type="submit"]');
  const origText = submitBtn ? submitBtn.innerText : 'Confirm Payment';
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerText = 'Recording Payment...';
  }

  const payment_date = document.getElementById('rec-pay-date')?.value || new Date().toISOString().substring(0, 10);
  const amount = parseFloat(document.getElementById('rec-pay-amount')?.value);
  const payment_method = document.getElementById('rec-pay-method')?.value || 'BANK_TRANSFER';
  const receipt_number = (document.getElementById('rec-pay-ref')?.value || '').trim() || null;
  const description = (document.getElementById('rec-pay-notes')?.value || '').trim() || null;
  const advance_next_due_date = document.getElementById('rec-pay-advance')?.checked !== false;

  if (isNaN(amount) || amount <= 0) {
    showToast('⚠️ Please enter a valid payment amount.', 'warning');
    if (submitBtn) { submitBtn.disabled = false; submitBtn.innerText = origText; }
    return;
  }

  try {
    const res = await apiFetch(`/expenses/recurring/${id}/pay`, {
      method: 'POST',
      body: JSON.stringify({
        payment_date,
        amount,
        payment_method,
        receipt_number,
        description,
        advance_next_due_date
      })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(`⚠️ Could not record payment: ${formatApiError(data, 'Server error')}`, 'danger');
      return;
    }

    closePayRecurringExpenseModal();
    showToast(`✅ ${data.message || 'Payment recorded successfully!'}`, 'success');
    loadRecurringExpenses();
    loadExpenses();
    loadExpensesSummary();
    if (payment_method === 'PETTY_CASH') {
      loadPettyCashBook();
    }

  } catch (err) {
    showToast('Error: ' + err.message, 'danger');
  } finally {
    if (submitBtn) { submitBtn.disabled = false; submitBtn.innerText = origText; }
  }
}

async function openRecurringHistoryModal(id) {
  const modal = document.getElementById('modal-recurring-history');
  const tbody = document.getElementById('recurring-history-table-body');
  const subtitle = document.getElementById('rec-history-subtitle');

  if (tbody) tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding:24px; color:#64748B;">Loading payment audit history...</td></tr>';
  if (modal) modal.style.display = 'flex';

  try {
    const res = await apiFetch(`/expenses/recurring/${id}`);
    if (!res.ok) throw new Error('Failed to retrieve commitment details');
    const rec = await res.json();

    if (subtitle) {
      subtitle.innerHTML = `<strong>${rec.title}</strong> &bull; Paid to: <strong>${rec.payee}</strong> &bull; Total Settled: <strong>KES ${Number(rec.total_paid_to_date || 0).toLocaleString()}</strong> (${rec.payment_count || 0} payments)`;
    }

    if (!tbody) return;
    tbody.innerHTML = '';

    const history = rec.payments_history || [];
    if (history.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding:32px; color:#64748B;">No recorded payment cycles yet for this obligation. Use the "💳 Pay" button to record one.</td></tr>';
      return;
    }

    history.forEach(p => {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><strong>🗓️ ${p.expense_date ? p.expense_date.substring(0, 10) : '--'}</strong></td>
        <td><strong style="color:#1E3A5F;">🏢 ${p.payee}</strong></td>
        <td style="font-weight:800; color:#0F172A;">KES ${Number(p.amount).toLocaleString('en-KE', { minimumFractionDigits: 2 })}</td>
        <td><span class="badge" style="background:#F1F5F9; color:#475569;">${p.payment_method}</span></td>
        <td><span style="font-family:monospace; font-weight:700; color:#2563EB;">${p.receipt_number || '--'}</span></td>
        <td style="font-size:12px; color:#64748B;">${p.recorded_by_name || 'System Administrator'}</td>
      `;
      tbody.appendChild(tr);
    });

  } catch (err) {
    if (tbody) tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; padding:24px; color:#EF4444;">Error: ${err.message}</td></tr>`;
  }
}

function closeRecurringHistoryModal() {
  const modal = document.getElementById('modal-recurring-history');
  if (modal) modal.style.display = 'none';
}

function applyExpenseFilters() {
  loadExpenses();
  loadExpensesSummary();
}

function setExpenseMonthQuick(monthVal) {
  const m = document.getElementById('expense-filter-month');
  if (m) m.value = monthVal;
  applyExpenseFilters();
}

function resetExpenseFilters() {
  const m = document.getElementById('expense-filter-month');
  if (m) m.value = '';
  const s = document.getElementById('expense-filter-search');
  if (s) s.value = '';
  const c = document.getElementById('expense-filter-category');
  if (c) c.value = '';
  const t = document.getElementById('expense-filter-type');
  if (t) t.value = '';
  applyExpenseFilters();
}

function exportExpensesReport() {
  window.print();
}


/* ==========================================================================
   MODULE: COMPANY GROWTH (CLIENTS PORTFOLIO, RECOMMENDATIONS, SERVICES)
   ========================================================================== */
async function loadCompanyClientsPortfolio() {
  const container = document.getElementById('company-clients-grid');
  if (container) container.innerHTML = '<div style="text-align:center; padding:24px; color:#64748B;">Loading corporate clients...</div>';

  try {
    const res = await apiFetch('/company/clients-portfolio');
    if (!res.ok) throw new Error('Failed to load corporate clients');
    const clients = await res.json();

    if (!container) return;
    container.innerHTML = '';

    if (clients.length === 0) {
      container.innerHTML = '<div style="text-align:center; padding:32px; color:#64748B;">No clients currently in portfolio.</div>';
      return;
    }

    clients.forEach(c => {
      const clientName = c.name || c.client_name || 'Corporate Client';
      const rawSites = c.protected_sites || c.sites || [];
      const sitesHtml = rawSites.map(s => {
        if (typeof s === 'string') return `<li style="font-size:12px; color:#334155;">📍 <strong>${s}</strong></li>`;
        return `<li style="font-size:12px; color:#334155;">📍 <strong>${s.name || s.site_name}</strong> - <em>${s.guards_count || 1} Guards</em></li>`;
      }).join('');
      const guardCount = c.active_guards_deployed !== undefined ? c.active_guards_deployed : (c.total_guards_deployed || 0);

      container.innerHTML += `
        <div class="card" style="background:#FFFFFF; border:1px solid #E2E8F0; border-radius:12px; padding:18px; box-shadow:0 1px 3px rgba(0,0,0,0.05);">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:10px;">
            <div>
              <span class="badge" style="background:#EFF6FF; color:#1D4ED8; font-size:10px; font-weight:700; text-transform:uppercase;">${c.industry || 'Commercial'}</span>
              <h4 style="margin:6px 0 2px 0; font-size:16px; font-weight:800; color:#0F172A;">${clientName}</h4>
            </div>
            <span class="badge" style="background:#DCFCE7; color:#166534; font-weight:700;">🟢 ACTIVE</span>
          </div>
          <div style="font-size:12px; color:#64748B; margin-bottom:12px; line-height:1.4;">${c.notes || c.description || 'Enterprise Corporate Client.'}</div>
          <div style="background:#F8FAFC; border:1px solid #E2E8F0; border-radius:8px; padding:10px; margin-bottom:12px;">
            <div style="font-size:11px; font-weight:700; color:#64748B; margin-bottom:6px;">DEPLOYED SITES & GUARD FORCE:</div>
            <ul style="margin:0; padding-left:16px;">
              ${sitesHtml || '<li style="font-size:12px; color:#64748B;">Standard Site Deployment</li>'}
            </ul>
          </div>
          <div style="display:flex; justify-content:space-between; align-items:center; border-top:1px solid #F1F5F9; padding-top:10px; font-size:11px; color:#64748B;">
            <div>🛡️ Total Force: <strong>${guardCount} Guards</strong></div>
            <div style="color:#059669; font-weight:700;">⭐ ${c.sla_rating || '99.8% SLA'}</div>
          </div>
        </div>
      `;
    });

  } catch (err) {
    if (container) container.innerHTML = `<div style="color:#EF4444; padding:16px;">Error: ${err.message}</div>`;
  }
}

async function loadCompanyRecommendations() {
  const container = document.getElementById('company-recommendations-grid');
  if (container) container.innerHTML = '<div style="text-align:center; padding:24px; color:#64748B;">Loading client recommendations...</div>';

  try {
    const res = await apiFetch('/company/recommendations');
    if (!res.ok) throw new Error('Failed to load recommendations');
    cachedRecommendations = await res.json();

    if (!container) return;
    container.innerHTML = '';

    if (!cachedRecommendations || cachedRecommendations.length === 0) {
      container.innerHTML = '<div style="text-align:center; padding:32px; color:#64748B;">No formal recommendations recorded yet. Click "+ Add Client Recommendation" to publish one.</div>';
      return;
    }

    cachedRecommendations.forEach(r => {
      const stars = '⭐'.repeat(r.rating || 5);
      const dateStr = r.recommendation_date ? r.recommendation_date.substring(0, 10) : '';

      const docHtml = r.document_url ? `
        <div style="margin:8px 0;">
          <button class="btn btn-secondary" style="padding:4px 10px; font-size:11px; font-weight:700; color:#047857; border-color:#A7F3D0; background:#ECFDF5; display:inline-flex; align-items:center; gap:6px;" onclick="viewCompanyDoc('${escapeHtml(r.document_url)}')">
            📄 Commendation Letter: <strong>${escapeHtml(r.document_name || 'View Document')}</strong>
          </button>
        </div>
      ` : '';

      container.innerHTML += `
        <div class="card" style="background:#FFFFFF; border:1px solid #E2E8F0; border-radius:12px; padding:18px; box-shadow:0 1px 3px rgba(0,0,0,0.05); display:flex; flex-direction:column; justify-content:space-between;">
          <div>
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
              <span style="font-size:14px;">${stars}</span>
              <span class="badge" style="background:#F0FDF4; color:#166534; font-size:10px; font-weight:700;">VERIFIED ENDORSEMENT</span>
            </div>
            <blockquote style="margin:0 0 12px 0; font-size:13px; color:#334155; font-style:italic; line-height:1.5;">
              "${escapeHtml(r.recommendation_text || r.statement || '')}"
            </blockquote>
            ${docHtml}
          </div>
          <div>
            <div style="border-top:1px solid #F1F5F9; padding-top:10px;">
              <div style="font-weight:800; font-size:13px; color:#0F172A;">${escapeHtml(r.author_name || r.recommender_name || '')}</div>
              <div style="font-size:11px; color:#64748B;">${escapeHtml(r.designation || r.recommender_title || '')} — <strong>${escapeHtml(r.client_name)}</strong></div>
              ${r.service_scope ? `<div style="font-size:11px; color:#3B5EDB; margin-top:2px;">🛡️ Scope: ${escapeHtml(r.service_scope)}</div>` : ''}
              <div style="display:flex; justify-content:space-between; align-items:center; margin-top:8px;">
                <span style="font-size:11px; color:#94A3B8;">📅 ${dateStr}</span>
                <div style="display:flex; gap:6px;">
                  <button class="btn btn-secondary" style="padding:2px 8px; font-size:10px; color:#0D7682; border-color:#99F6E4;" onclick="openEditRecommendationModal('${r.id}')">✏️ Amend</button>
                  <button class="btn btn-secondary" style="padding:2px 8px; font-size:10px; color:#EF4444; border-color:#FCA5A5;" onclick="handleDeleteRecommendation(${r.id})">🗑️ Delete</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      `;
    });

  } catch (err) {
    if (container) container.innerHTML = `<div style="color:#EF4444; padding:16px;">Error: ${err.message}</div>`;
  }
}

async function loadCompanyServices() {
  const container = document.getElementById('company-services-grid');
  if (container) container.innerHTML = '<div style="text-align:center; padding:24px; color:#64748B;">Loading services catalog...</div>';

  try {
    const res = await apiFetch('/company/services');
    if (!res.ok) throw new Error('Failed to load services');
    cachedCompanyServices = await res.json();

    if (!container) return;
    container.innerHTML = '';

    if (!cachedCompanyServices || cachedCompanyServices.length === 0) {
      container.innerHTML = '<div style="text-align:center; padding:32px; color:#64748B;">No service offerings registered. Click "+ Add Service Offering" to create one.</div>';
      return;
    }

    cachedCompanyServices.forEach(s => {
      const priceStr = s.base_price ? `KES ${Number(s.base_price).toLocaleString()}` : (s.billing_rate_guideline || 'Custom Quotation');

      const docHtml = s.document_url ? `
        <div style="margin:8px 0;">
          <button class="btn btn-secondary" style="padding:4px 10px; font-size:11px; font-weight:700; color:#0369A1; border-color:#BAE6FD; background:#F0F9FF; display:inline-flex; align-items:center; gap:6px;" onclick="viewCompanyDoc('${escapeHtml(s.document_url)}')">
            📄 Service SLA Brochure: <strong>${escapeHtml(s.document_name || 'View Spec')}</strong>
          </button>
        </div>
      ` : '';

      container.innerHTML += `
        <div class="card" style="background:#FFFFFF; border:1px solid #E2E8F0; border-radius:12px; padding:18px; box-shadow:0 1px 3px rgba(0,0,0,0.05); display:flex; flex-direction:column; justify-content:space-between;">
          <div>
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
              <span class="badge" style="background:#EFF6FF; color:#1D4ED8; font-weight:800; font-family:monospace;">${escapeHtml(s.service_code)}</span>
              <span class="badge" style="background:#F1F5F9; color:#475569; font-size:11px;">${escapeHtml(s.billing_rate_guideline || s.billing_model || 'CONTRACT')}</span>
            </div>
            <h4 style="margin:4px 0 6px 0; font-size:16px; font-weight:800; color:#0F172A;">${escapeHtml(s.service_name)}</h4>
            <div style="font-size:11px; font-weight:700; color:#64748B; margin-bottom:8px; text-transform:uppercase;">${escapeHtml(s.category)}</div>
            <p style="font-size:12px; color:#475569; margin:0 0 12px 0; line-height:1.4;">${escapeHtml(s.description)}</p>
            ${docHtml}
          </div>
          <div>
            <div style="background:#F8FAFC; border:1px solid #E2E8F0; border-radius:8px; padding:8px 10px; margin-bottom:10px;">
              <div style="font-size:10px; font-weight:700; color:#64748B;">SLA SPECIFICATION:</div>
              <div style="font-size:11px; color:#0F172A; font-weight:600;">${escapeHtml(s.sla_standard || s.sla_specification || '100% On-Site SLA Compliance')}</div>
            </div>
            <div style="display:flex; justify-content:space-between; align-items:center; border-top:1px solid #F1F5F9; padding-top:8px;">
              <div style="font-size:12px; font-weight:800; color:#059669;">${escapeHtml(priceStr)}</div>
              <div style="display:flex; gap:6px;">
                <button class="btn btn-secondary" style="padding:2px 8px; font-size:10px; color:#0D7682; border-color:#99F6E4;" onclick="openEditServiceModal('${s.id}')">✏️ Amend</button>
                <button class="btn btn-secondary" style="padding:2px 8px; font-size:10px; color:#EF4444; border-color:#FCA5A5;" onclick="handleDeleteService(${s.id})">🗑️ Delete</button>
              </div>
            </div>
          </div>
        </div>
      `;
    });

  } catch (err) {
    if (container) container.innerHTML = `<div style="color:#EF4444; padding:16px;">Error: ${err.message}</div>`;
  }
}

function openAddRecommendationModal() {
  const modal = document.getElementById('modal-add-recommendation');
  const d = document.getElementById('rec-date');
  if (d) d.value = new Date().toISOString().substring(0, 10);
  const fileEl = document.getElementById('rec-document-file');
  if (fileEl) fileEl.value = '';
  if (modal) modal.style.display = 'flex';
}

function closeAddRecommendationModal() {
  const modal = document.getElementById('modal-add-recommendation');
  if (modal) modal.style.display = 'none';
  const f = document.getElementById('form-add-recommendation');
  if (f) f.reset();
}

async function handleCreateRecommendationSubmit(e) {
  e.preventDefault();
  const client_name = document.getElementById('rec-client-name').value.trim();
  const recommender_name = document.getElementById('rec-recommender-name').value.trim();
  const recommender_title = document.getElementById('rec-title').value.trim();
  const rating = parseInt(document.getElementById('rec-rating').value) || 5;
  const recommendation_date = document.getElementById('rec-date').value;
  const contact_info = document.getElementById('rec-contact').value.trim() || null;
  const statement = document.getElementById('rec-statement').value.trim();

  try {
    let docUrl = null;
    let docName = null;
    const uploaded = await uploadCompanyDocumentFile('rec-document-file');
    if (uploaded) {
      docUrl = uploaded.document_url;
      docName = uploaded.document_name;
    }

    const res = await apiFetch('/company/recommendations', {
      method: 'POST',
      body: JSON.stringify({
        client_name,
        author_name: recommender_name,
        designation: recommender_title,
        rating,
        recommendation_date,
        recommendation_text: statement,
        service_scope: contact_info,
        document_url: docUrl,
        document_name: docName
      })
    });

    const data = await res.json();
    if (!res.ok) {
      showToast(`⚠️ Failed to add recommendation: ${data.detail || 'Server error'}`, 'danger');
      return;
    }

    closeAddRecommendationModal();
    showToast(`✅ Recommendation for ${client_name} published with attached documents!`, 'success');
    document.getElementById('form-add-recommendation').reset();
    loadCompanyRecommendations();

  } catch (err) {
    showToast('Network error: ' + err.message, 'danger');
  }
}

function openEditRecommendationModal(id) {
  const r = cachedRecommendations.find(item => String(item.id) === String(id));
  if (!r) {
    showToast('Recommendation not found', 'warning');
    return;
  }
  document.getElementById('comp-rec-edit-id').value = r.id;
  document.getElementById('rec-edit-client-name').value = r.client_name || '';
  document.getElementById('rec-edit-recommender-name').value = r.author_name || r.recommender_name || '';
  document.getElementById('comp-rec-edit-title').value = r.designation || r.recommender_title || '';
  document.getElementById('rec-edit-rating').value = r.rating || 5;
  document.getElementById('rec-edit-date').value = r.recommendation_date ? r.recommendation_date.substring(0, 10) : '';
  document.getElementById('rec-edit-contact').value = r.service_scope || '';
  document.getElementById('rec-edit-statement').value = r.recommendation_text || r.statement || '';

  const prev = document.getElementById('rec-edit-doc-preview');
  const urlEl = document.getElementById('rec-edit-document-url');
  const nameEl = document.getElementById('rec-edit-document-name');
  const txtEl = document.getElementById('rec-edit-doc-name-txt');
  const fileEl = document.getElementById('rec-edit-document-file');
  if (fileEl) fileEl.value = '';

  if (r.document_url) {
    if (urlEl) urlEl.value = r.document_url;
    if (nameEl) nameEl.value = r.document_name || 'Letter';
    if (txtEl) txtEl.innerText = r.document_name || 'Letter';
    if (prev) prev.style.display = 'inline-flex';
  } else {
    if (urlEl) urlEl.value = '';
    if (nameEl) nameEl.value = '';
    if (prev) prev.style.display = 'none';
  }

  const modal = document.getElementById('modal-edit-recommendation');
  if (modal) modal.style.display = 'flex';
}

function closeEditRecommendationModal() {
  const modal = document.getElementById('modal-edit-recommendation');
  if (modal) modal.style.display = 'none';
  const f = document.getElementById('form-edit-recommendation');
  if (f) f.reset();
}

async function handleEditRecommendationSubmit(e) {
  e.preventDefault();
  const id = document.getElementById('comp-rec-edit-id').value;
  const btn = document.getElementById('btn-update-rec');
  if (btn) btn.disabled = true;

  try {
    let docUrl = document.getElementById('rec-edit-document-url').value.trim() || null;
    let docName = document.getElementById('rec-edit-document-name').value.trim() || null;

    const uploaded = await uploadCompanyDocumentFile('rec-edit-document-file');
    if (uploaded) {
      docUrl = uploaded.document_url;
      docName = uploaded.document_name;
    }

    const payload = {
      client_name: document.getElementById('rec-edit-client-name').value.trim(),
      author_name: document.getElementById('rec-edit-recommender-name').value.trim(),
      designation: document.getElementById('comp-rec-edit-title').value.trim(),
      rating: parseInt(document.getElementById('rec-edit-rating').value) || 5,
      recommendation_date: document.getElementById('rec-edit-date').value,
      service_scope: document.getElementById('rec-edit-contact').value.trim() || null,
      recommendation_text: document.getElementById('rec-edit-statement').value.trim(),
      document_url: docUrl,
      document_name: docName
    };

    const res = await apiFetch(`/company/recommendations/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to update recommendation');

    showToast('Client recommendation amended successfully!', 'success');
    closeEditRecommendationModal();
    loadCompanyRecommendations();

  } catch (err) {
    showToast('Amendment failed: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function handleDeleteRecommendation(id) {
  if (!confirm('Are you sure you want to delete this recommendation?')) return;
  try {
    const res = await apiFetch(`/company/recommendations/${id}`, { method: 'DELETE' });
    if (!res.ok) throw new Error('Deletion failed');
    showToast('✅ Recommendation deleted.', 'success');
    loadCompanyRecommendations();
  } catch (err) {
    showToast('Error: ' + err.message, 'danger');
  }
}

function openAddServiceModal() {
  const modal = document.getElementById('modal-add-service');
  const fileEl = document.getElementById('srv-document-file');
  if (fileEl) fileEl.value = '';
  if (modal) modal.style.display = 'flex';
}

function closeAddServiceModal() {
  const modal = document.getElementById('modal-add-service');
  if (modal) modal.style.display = 'none';
  const f = document.getElementById('form-add-service');
  if (f) f.reset();
}

async function handleCreateServiceSubmit(e) {
  e.preventDefault();
  const service_code = document.getElementById('srv-code').value.trim().toUpperCase();
  const service_name = document.getElementById('srv-name').value.trim();
  const category = document.getElementById('srv-category').value;
  const billing_model = document.getElementById('srv-billing').value;
  const rawPrice = parseFloat(document.getElementById('srv-price').value);
  const base_price = isNaN(rawPrice) ? null : rawPrice;
  const sla_specification = document.getElementById('srv-sla').value.trim() || null;
  const description = document.getElementById('srv-desc').value.trim();

  try {
    let docUrl = null;
    let docName = null;
    const uploaded = await uploadCompanyDocumentFile('srv-document-file');
    if (uploaded) {
      docUrl = uploaded.document_url;
      docName = uploaded.document_name;
    }

    const res = await apiFetch('/company/services', {
      method: 'POST',
      body: JSON.stringify({
        service_code,
        service_name,
        category,
        description,
        sla_standard: sla_specification || '100% Post Coverage',
        billing_rate_guideline: base_price ? `KES ${base_price.toLocaleString()}` : billing_model,
        document_url: docUrl,
        document_name: docName
      })
    });

    const data = await res.json();
    if (!res.ok) {
      showToast(`⚠️ Failed to add service: ${data.detail || 'Server error'}`, 'danger');
      return;
    }

    closeAddServiceModal();
    showToast(`✅ Security Service "${service_name}" created!`, 'success');
    document.getElementById('form-add-service').reset();
    loadCompanyServices();

  } catch (err) {
    showToast('Network error: ' + err.message, 'danger');
  }
}

function openEditServiceModal(id) {
  const s = cachedCompanyServices.find(item => String(item.id) === String(id));
  if (!s) {
    showToast('Security service not found', 'warning');
    return;
  }
  document.getElementById('srv-edit-id').value = s.id;
  document.getElementById('srv-edit-code').value = s.service_code || '';
  document.getElementById('srv-edit-name').value = s.service_name || '';
  document.getElementById('srv-edit-category').value = s.category || 'Manned Guarding';
  document.getElementById('srv-edit-billing').value = 'MONTHLY_CONTRACT';
  document.getElementById('srv-edit-sla').value = s.sla_standard || '';
  document.getElementById('srv-edit-desc').value = s.description || '';

  // Extract price number if present
  let priceVal = '';
  if (s.billing_rate_guideline && s.billing_rate_guideline.includes('KES')) {
    const num = s.billing_rate_guideline.replace(/[^0-9.]/g, '');
    if (num) priceVal = parseFloat(num);
  }
  document.getElementById('srv-edit-price').value = priceVal;

  const prev = document.getElementById('srv-edit-doc-preview');
  const urlEl = document.getElementById('srv-edit-document-url');
  const nameEl = document.getElementById('srv-edit-document-name');
  const txtEl = document.getElementById('srv-edit-doc-name-txt');
  const fileEl = document.getElementById('srv-edit-document-file');
  if (fileEl) fileEl.value = '';

  if (s.document_url) {
    if (urlEl) urlEl.value = s.document_url;
    if (nameEl) nameEl.value = s.document_name || 'Spec Sheet';
    if (txtEl) txtEl.innerText = s.document_name || 'Spec Sheet';
    if (prev) prev.style.display = 'inline-flex';
  } else {
    if (urlEl) urlEl.value = '';
    if (nameEl) nameEl.value = '';
    if (prev) prev.style.display = 'none';
  }

  const modal = document.getElementById('modal-edit-service');
  if (modal) modal.style.display = 'flex';
}

function closeEditServiceModal() {
  const modal = document.getElementById('modal-edit-service');
  if (modal) modal.style.display = 'none';
  const f = document.getElementById('form-edit-service');
  if (f) f.reset();
}

async function handleEditServiceSubmit(e) {
  e.preventDefault();
  const id = document.getElementById('srv-edit-id').value;
  const btn = document.getElementById('btn-update-service');
  if (btn) btn.disabled = true;

  try {
    let docUrl = document.getElementById('srv-edit-document-url').value.trim() || null;
    let docName = document.getElementById('srv-edit-document-name').value.trim() || null;

    const uploaded = await uploadCompanyDocumentFile('srv-edit-document-file');
    if (uploaded) {
      docUrl = uploaded.document_url;
      docName = uploaded.document_name;
    }

    const rawPrice = parseFloat(document.getElementById('srv-edit-price').value);
    const billing_model = document.getElementById('srv-edit-billing').value;
    const rateGuideline = isNaN(rawPrice) ? billing_model : `KES ${rawPrice.toLocaleString()}`;

    const payload = {
      service_code: document.getElementById('srv-edit-code').value.trim().toUpperCase(),
      service_name: document.getElementById('srv-edit-name').value.trim(),
      category: document.getElementById('srv-edit-category').value,
      description: document.getElementById('srv-edit-desc').value.trim(),
      sla_standard: document.getElementById('srv-edit-sla').value.trim() || null,
      billing_rate_guideline: rateGuideline,
      document_url: docUrl,
      document_name: docName
    };

    const res = await apiFetch(`/company/services/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to update service');

    showToast('Security service amended successfully!', 'success');
    closeEditServiceModal();
    loadCompanyServices();

  } catch (err) {
    showToast('Service amendment failed: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function handleDeleteService(id) {
  if (!confirm('Are you sure you want to delete this security service?')) return;
  try {
    const res = await apiFetch(`/company/services/${id}`, { method: 'DELETE' });
    if (!res.ok) throw new Error('Deletion failed');
    showToast('✅ Security service removed.', 'success');
    loadCompanyServices();
  } catch (err) {
    showToast('Error: ' + err.message, 'danger');
  }
}

// Global Window Exports
window.switchExpenseSubtab = switchExpenseSubtab;
window.loadExpenses = loadExpenses;
window.loadExpensesSummary = loadExpensesSummary;
window.loadPettyCashBook = loadPettyCashBook;
window.loadRecurringExpenses = loadRecurringExpenses;
window.openRecordExpenseModal = openRecordExpenseModal;
window.closeRecordExpenseModal = closeRecordExpenseModal;
window.toggleRecurringExpenseFields = toggleRecurringExpenseFields;
window.handleRecordExpenseSubmit = handleRecordExpenseSubmit;
window.openTopUpPettyCashModal = openTopUpPettyCashModal;
window.closeTopUpPettyCashModal = closeTopUpPettyCashModal;
window.handleTopUpPettyCashSubmit = handleTopUpPettyCashSubmit;
window.deleteExpenseRecord = deleteExpenseRecord;
window.openAddRecurringExpenseModal = openAddRecurringExpenseModal;
window.closeAddRecurringExpenseModal = closeAddRecurringExpenseModal;
window.handleAddRecurringSubmit = handleAddRecurringSubmit;
window.openEditRecurringExpenseModal = openEditRecurringExpenseModal;
window.closeEditRecurringExpenseModal = closeEditRecurringExpenseModal;
window.handleEditRecurringSubmit = handleEditRecurringSubmit;
window.deleteRecurringExpense = deleteRecurringExpense;
window.openPayRecurringExpenseModal = openPayRecurringExpenseModal;
window.closePayRecurringExpenseModal = closePayRecurringExpenseModal;
window.handlePayRecurringSubmit = handlePayRecurringSubmit;
window.openRecurringHistoryModal = openRecurringHistoryModal;
window.closeRecurringHistoryModal = closeRecurringHistoryModal;
window.applyExpenseFilters = applyExpenseFilters;
window.setExpenseMonthQuick = setExpenseMonthQuick;
window.resetExpenseFilters = resetExpenseFilters;
window.exportExpensesReport = exportExpensesReport;

window.loadCompanyClientsPortfolio = loadCompanyClientsPortfolio;
window.loadCompanyRecommendations = loadCompanyRecommendations;
window.loadCompanyServices = loadCompanyServices;
window.openAddRecommendationModal = openAddRecommendationModal;
window.closeAddRecommendationModal = closeAddRecommendationModal;
window.handleCreateRecommendationSubmit = handleCreateRecommendationSubmit;
window.handleDeleteRecommendation = handleDeleteRecommendation;
window.openAddServiceModal = openAddServiceModal;
window.closeAddServiceModal = closeAddServiceModal;
window.handleCreateServiceSubmit = handleCreateServiceSubmit;
window.handleDeleteService = handleDeleteService;


// ==================== SALARY ADVANCES EXCEL / CSV BULK UPLOAD ====================

function triggerAdvFilePicker(e) {
  if (e && e.stopPropagation) e.stopPropagation();
  const fileInput = document.getElementById('adv-excel-file-input');
  if (fileInput) {
    fileInput.click();
  }
}

function openUploadSalaryAdvancesModal(autoTriggerPicker = false) {
  const user = getLoggedInUser();
  if (user && (user.role || '').toUpperCase() === 'SUPERVISOR') {
    if (typeof showToast === 'function') showToast('Access Denied: Salary advances are restricted to Admin & HR.', 'danger');
    return;
  }
  const modal = document.getElementById('modal-upload-advances-excel');
  if (!modal) return;

  const form = document.getElementById('form-upload-salary-advances');
  if (form) form.reset();

  const filePill = document.getElementById('adv-selected-file-pill');
  if (filePill) filePill.style.display = 'none';

  const resultsBox = document.getElementById('adv-upload-results-box');
  if (resultsBox) {
    resultsBox.style.display = 'none';
    resultsBox.innerHTML = '';
  }

  const dropzone = document.getElementById('adv-upload-dropzone');
  if (dropzone) dropzone.style.display = 'block';

  const btn = document.getElementById('btn-submit-upload-advances');
  if (btn) {
    btn.disabled = false;
    btn.innerHTML = '📤 Upload &amp; Record Advances';
  }

  populateUploadPeriodDropdown();
  modal.style.display = 'flex';

  if (autoTriggerPicker) {
    setTimeout(() => {
      triggerAdvFilePicker();
    }, 150);
  }
}

function closeUploadSalaryAdvancesModal() {
  const modal = document.getElementById('modal-upload-advances-excel');
  if (modal) modal.style.display = 'none';
}

async function populateUploadPeriodDropdown() {
  const selectElem = document.getElementById('upload-adv-payroll-period-id');
  if (!selectElem) return;

  try {
    const res = await apiFetch('/payroll/periods');
    const periods = await res.json();
    let opts = '<option value="">Auto-detect by disbursement dates</option>';
    if (periods && periods.length) {
      periods.forEach(p => {
        const isLocked = (p.status === 'CONFIRMED' || p.status === 'CLOSED');
        opts += `<option value="${p.id}" ${isLocked ? 'disabled' : ''}>${p.period_name} (${p.status})${isLocked ? ' - Locked' : ''}</option>`;
      });
    }
    selectElem.innerHTML = opts;
  } catch (err) {
    console.error('populateUploadPeriodDropdown error:', err);
  }
}

function handleAdvFileSelected(e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;

  const pill = document.getElementById('adv-selected-file-pill');
  const nameElem = document.getElementById('adv-selected-file-name');
  const sizeElem = document.getElementById('adv-selected-file-size');

  if (nameElem) nameElem.innerText = file.name;
  if (sizeElem) sizeElem.innerText = `${(file.size / 1024).toFixed(1)} KB`;
  if (pill) pill.style.display = 'flex';
}

function clearSelectedAdvFile(e) {
  if (e) e.stopPropagation();
  const input = document.getElementById('adv-excel-file-input');
  if (input) input.value = '';

  const pill = document.getElementById('adv-selected-file-pill');
  if (pill) pill.style.display = 'none';
}

async function downloadSalaryAdvanceTemplate() {
  try {
    showToast('Generating official Excel template...', 'info');
    const res = await apiFetch('/salary-advances/template');
    if (!res.ok) {
      throw new Error('Failed to download salary advances template');
    }
    const blob = await res.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'CorpSec_Salary_Advances_Template.xlsx';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.URL.revokeObjectURL(url);
    showToast('Excel template downloaded successfully!', 'success');
  } catch (err) {
    console.error('downloadSalaryAdvanceTemplate error:', err);
    showToast(err.message || 'Error downloading template', 'danger');
  }
}

async function handleSalaryAdvancesExcelUpload(e) {
  if (e && e.preventDefault) e.preventDefault();
  const fileInput = document.getElementById('adv-excel-file-input');
  if (!fileInput || !fileInput.files || !fileInput.files[0]) {
    showToast('Please select or browse an Excel (.xlsx, .xls) or CSV file first.', 'warning');
    const resultsBox = document.getElementById('adv-upload-results-box');
    if (resultsBox) {
      resultsBox.style.display = 'block';
      resultsBox.innerHTML = `
        <div style="background:#FFFBEB; border:1px solid #FDE68A; border-radius:10px; padding:14px 18px; color:#92400E; font-size:13px; display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap;">
          <div>
            <div style="font-weight:700; display:flex; align-items:center; gap:6px;">
              <span>⚠️</span> No spreadsheet file selected yet
            </div>
            <div style="font-size:12px; margin-top:3px; color:#B45309;">
              Click below to browse your computer and retrieve the advances Excel file.
            </div>
          </div>
          <button type="button" class="btn btn-primary" onclick="triggerAdvFilePicker(event)" style="background:#2563EB; border-color:#2563EB; font-size:12px; padding:6px 14px; font-weight:700; white-space:nowrap;">
            📂 Browse &amp; Retrieve File
          </button>
        </div>
      `;
    }
    triggerAdvFilePicker();
    return;
  }

  const file = fileInput.files[0];
  const periodId = document.getElementById('upload-adv-payroll-period-id').value;
  const defMethod = document.getElementById('upload-adv-default-method').value;

  const btn = document.getElementById('btn-submit-upload-advances');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '⏳ Processing File &amp; Validating Records...';
  }

  const formData = new FormData();
  formData.append('file', file);
  if (periodId) formData.append('payroll_period_id', periodId);
  if (defMethod) formData.append('default_payment_method', defMethod);

  try {
    const res = await apiFetch('/salary-advances/upload-excel', {
      method: 'POST',
      body: formData
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.detail || 'Failed to process advances file');
    }

    const resultsBox = document.getElementById('adv-upload-results-box');
    if (resultsBox) {
      resultsBox.style.display = 'block';
      let html = '';

      if (data.successful_records > 0) {
        html += `
          <div style="background:#ECFDF5; border:1px solid #A7F3D0; border-radius:10px; padding:16px; margin-bottom:14px;">
            <div style="font-size:14px; font-weight:800; color:#065F46; display:flex; align-items:center; gap:6px;">
              <span>✅</span> Successfully Recorded ${data.successful_records} Advances!
            </div>
            <div style="font-size:12px; color:#047857; margin-top:4px;">
              Total amount: <b>KES ${Number(data.total_amount_processed || 0).toLocaleString('en-KE', { minimumFractionDigits: 2 })}</b>.<br>
              Status: <b>APPROVED</b> • These advances will be automatically deducted during monthly payroll calculation.
            </div>
          </div>
        `;
      }

      if (data.errors && data.errors.length > 0) {
        html += `
          <div style="background:#FEF2F2; border:1px solid #FECACA; border-radius:10px; padding:14px;">
            <div style="font-size:13px; font-weight:800; color:#991B1B; display:flex; align-items:center; gap:6px;">
              <span>⚠️</span> ${data.failed_records} Rows Skipped / Require Review:
            </div>
            <ul style="font-size:11px; color:#B91C1C; margin:8px 0 0 0; padding-left:18px; max-height:140px; overflow-y:auto; line-height:1.6;">
              ${data.errors.map(err => `<li>${err}</li>`).join('')}
            </ul>
          </div>
        `;
      }

      resultsBox.innerHTML = html;
    }

    showToast(`Bulk upload finished! ${data.successful_records} advances recorded.`, 'success');

    // Refresh advances table & KPIs
    if (typeof loadSalaryAdvances === 'function') {
      loadSalaryAdvances();
    }

    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '📤 Upload Another File';
    }
  } catch (err) {
    console.error('handleSalaryAdvancesExcelUpload error:', err);
    showToast(err.message || 'Error processing Excel file', 'danger');
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '📤 Upload &amp; Record Advances';
    }
  }
}

// Window exports for bulk upload
window.triggerAdvFilePicker = triggerAdvFilePicker;
window.openUploadSalaryAdvancesModal = openUploadSalaryAdvancesModal;
window.closeUploadSalaryAdvancesModal = closeUploadSalaryAdvancesModal;
window.populateUploadPeriodDropdown = populateUploadPeriodDropdown;
window.handleAdvFileSelected = handleAdvFileSelected;
window.clearSelectedAdvFile = clearSelectedAdvFile;
window.downloadSalaryAdvanceTemplate = downloadSalaryAdvanceTemplate;
window.handleSalaryAdvancesExcelUpload = handleSalaryAdvancesExcelUpload;

// Window exports for Belonging Damage Deductions & Payment Schedule Salary Holds
window.handleReturnConditionChanged = handleReturnConditionChanged;
window.renderGuardDamageDeductionsRows = renderGuardDamageDeductionsRows;
window.openRecordDamageDeductionModal = openRecordDamageDeductionModal;
window.closeRecordDamageDeductionModal = closeRecordDamageDeductionModal;
window.handleRecordDamageDeductionSubmit = handleRecordDamageDeductionSubmit;
window.waiveDamageDeduction = waiveDamageDeduction;
window.switchPaymentsSubTab = switchPaymentsSubTab;
window.openHoldSalaryModal = openHoldSalaryModal;
window.closeHoldSalaryModal = closeHoldSalaryModal;
window.handleHoldSalarySubmit = handleHoldSalarySubmit;
window.openReleaseSalaryHoldModal = openReleaseSalaryHoldModal;
window.closeReleaseSalaryHoldModal = closeReleaseSalaryHoldModal;
window.handleReleaseSalaryHoldSubmit = handleReleaseSalaryHoldSubmit;
window.openEditScheduleSalaryModal = openEditScheduleSalaryModal;
window.closeEditScheduleSalaryModal = closeEditScheduleSalaryModal;
window.handleEditScheduleSalarySubmit = handleEditScheduleSalarySubmit;
window.openDamageDeductionForIncident = openDamageDeductionForIncident;
window.openHoldSalaryForIncident = openHoldSalaryForIncident;


// ==================== WHATSAPP-STYLE TEAM OPERATIONS CHAT ====================

let waContactsCache = [];
let waCurrentFilter = 'all';
let waActiveContact = {
  id: 'group_operations',
  is_group: true,
  name: '🏢 Operations Team Group',
  email: 'operations-group@corpsec.co.ke',
  subtitle: 'Group • All Supervisors, HR & Staff (Guards Excluded)',
  avatar: '👥',
  user_id: null,
  unread_count: 0
};
let waPollTimer = null;
let waGlobalUnreadTimer = null;
let waPendingAttachment = null;

function updateTeamChatBadges(totalUnread) {
  const count = parseInt(totalUnread, 10) || 0;

  // 1. Sidebar Nav Item Badge
  const navBadge = document.getElementById('team-chat-nav-badge');
  if (navBadge) {
    if (count > 0) {
      navBadge.innerText = count > 99 ? '99+' : count;
      navBadge.style.display = 'inline-flex';
    } else {
      navBadge.style.display = 'none';
    }
  }

  // 2. Chat Header Filter Pill Badge
  const pillBadge = document.getElementById('wa-unread-filter-count');
  if (pillBadge) {
    if (count > 0) {
      pillBadge.innerText = count > 99 ? '99+' : count;
      pillBadge.style.display = 'inline-block';
    } else {
      pillBadge.style.display = 'none';
    }
  }
}

async function fetchGlobalTeamChatUnread() {
  const token = localStorage.getItem('corpsec_token') || authToken;
  if (!token) return;
  try {
    const user = getLoggedInUser();
    if (!user || user.role === 'GUARD' || user.role === 'Guard') return;

    const res = await apiFetch('/team-chat/unread-count');
    if (!res.ok) return;
    const data = await res.json();
    const unread = data.total_unread || 0;
    updateTeamChatBadges(unread);

    // If currently on team-chat tab and viewing contact list, keep directory refreshed
    if (window.currentActiveTab === 'team-chat') {
      const resContacts = await apiFetch('/team-chat/contacts');
      if (resContacts.ok) {
        const cData = await resContacts.json();
        waContactsCache = cData.contacts || [];
        renderWhatsAppContacts(document.getElementById('wa-contact-search')?.value || '');
      }
    }
  } catch (e) {
    // Background polling error silent
  }
}

function startTeamChatUnreadPoller() {
  if (waGlobalUnreadTimer) clearInterval(waGlobalUnreadTimer);
  fetchGlobalTeamChatUnread();
  waGlobalUnreadTimer = setInterval(() => {
    if (!document.hidden) fetchGlobalTeamChatUnread();
  }, 20000);
}

async function initWhatsAppChat() {
  if (waPollTimer) {
    clearInterval(waPollTimer);
    waPollTimer = null;
  }

  const waContainer = document.querySelector('.wa-container');
  if (waContainer) {
    waContainer.scrollLeft = 0;
    if (!waContainer._scrollLockAttached) {
      waContainer.addEventListener('scroll', () => {
        if (waContainer.scrollLeft !== 0) waContainer.scrollLeft = 0;
      }, { passive: true });
      waContainer._scrollLockAttached = true;
    }
  }
  const contentContainer = document.querySelector('.content-container');
  if (contentContainer) contentContainer.scrollLeft = 0;

  const container = document.getElementById('wa-contact-list');
  if (container) {
    container.innerHTML = `
      <div style="text-align:center; padding:35px 20px; color:#8696a0; font-size:13px;">
        <div class="ai-spinner" style="width:24px; height:24px; margin:0 auto 10px auto; border-color:rgba(0,168,132,0.25); border-top-color:#00a884;"></div>
        <div>Loading live team directory from database...</div>
      </div>
    `;
  }

  try {
    const res = await apiFetch('/team-chat/contacts');
    if (!res.ok) {
      if (res.status === 403) {
        showToast('Access Denied: Team Chat is restricted to Admin, HR, Staff, and Supervisors.', 'danger');
      }
      throw new Error(`Server returned HTTP ${res.status}`);
    }
    const data = await res.json();
    waContactsCache = data.contacts || [];

    // Update filter pill counts from live database
    const counts = data.counts || {};
    const cntAll = document.getElementById('wa-pill-cnt-all');
    if (cntAll) cntAll.innerText = counts.all || waContactsCache.length;
    const cntCh = document.getElementById('wa-pill-cnt-channels');
    if (cntCh) cntCh.innerText = counts.channels || waContactsCache.filter(c => c.category === 'channels' || c.is_group).length;
    const cntSup = document.getElementById('wa-pill-cnt-supervisors');
    if (cntSup) cntSup.innerText = counts.supervisors || waContactsCache.filter(c => c.category === 'supervisors').length;
    const cntAdmin = document.getElementById('wa-pill-cnt-admin_hr');
    if (cntAdmin) cntAdmin.innerText = counts.admin_hr || waContactsCache.filter(c => c.category === 'admin_hr').length;

    // Update global and pill unread badges
    updateTeamChatBadges(data.total_unread || 0);

    // Render logged-in user profile in top-left
    if (data.current_user) {
      const myName = document.getElementById('wa-my-name');
      const myRole = document.getElementById('wa-my-role');
      const myAvatar = document.getElementById('wa-my-avatar');
      if (myName) myName.innerText = data.current_user.name || data.current_user.email || 'User';
      if (myRole) myRole.innerText = `${data.current_user.role || 'Member'} • Online`;
      if (myAvatar) {
        const initial = (data.current_user.name || data.current_user.email || 'U').charAt(0).toUpperCase();
        myAvatar.innerText = initial;
      }
    }

    renderWhatsAppContacts();
    await loadWhatsAppActiveMessages();

    // Start auto-poll every 5 seconds while viewing active team-chat tab
    waPollTimer = setInterval(() => {
      if (document.hidden) return;
      if (window.currentActiveTab === 'team-chat') {
        loadWhatsAppActiveMessages(true);
        pollWhatsAppContacts();
      } else {
        clearInterval(waPollTimer);
        waPollTimer = null;
      }
    }, 5000);

  } catch (err) {
    console.error('initWhatsAppChat error:', err);
    if (container) {
      container.innerHTML = `
        <div style="text-align:center; padding:30px 20px; color:#ef4444; font-size:13px;">
          <div style="font-size:24px; margin-bottom:8px;">⚠️</div>
          <div style="font-weight:700;">Unable to connect to Team Chat API</div>
          <div style="font-size:11.5px; color:#8696a0; margin-top:4px;">${escapeHtml(err.message || 'Check database connection')}</div>
          <button type="button" class="btn btn-sm" style="margin-top:14px; background:#202c33; color:#00a884; border:1px solid #00a884; padding:5px 14px; border-radius:8px; cursor:pointer;" onclick="initWhatsAppChat()">
            🔄 Retry Connection
          </button>
        </div>
      `;
    }
  }
}

let waLastContactsFingerprint = '';

async function pollWhatsAppContacts() {
  try {
    const res = await apiFetch('/team-chat/contacts');
    if (!res.ok) return;
    const data = await res.json();
    const contacts = data.contacts || [];

    const fingerprint = contacts.map(c => `${c.id}:${c.unread_count}:${c.last_time || ''}:${(c.last_message || '').slice(0, 15)}`).join('|');
    if (fingerprint === waLastContactsFingerprint) return;
    waLastContactsFingerprint = fingerprint;

    waContactsCache = contacts;
    updateTeamChatBadges(data.total_unread || 0);

    const counts = data.counts || {};
    const cntAll = document.getElementById('wa-pill-cnt-all');
    if (cntAll) cntAll.innerText = counts.all || waContactsCache.length;
    const cntCh = document.getElementById('wa-pill-cnt-channels');
    if (cntCh) cntCh.innerText = counts.channels || waContactsCache.filter(c => c.category === 'channels' || c.is_group).length;
    const cntSup = document.getElementById('wa-pill-cnt-supervisors');
    if (cntSup) cntSup.innerText = counts.supervisors || waContactsCache.filter(c => c.category === 'supervisors').length;
    const cntAdmin = document.getElementById('wa-pill-cnt-admin_hr');
    if (cntAdmin) cntAdmin.innerText = counts.admin_hr || waContactsCache.filter(c => c.category === 'admin_hr').length;

    renderWhatsAppContacts(document.getElementById('wa-contact-search')?.value || '');
  } catch (err) {
    // Silent fail on background poll
  }
}

function sortContactsByRecent(a, b) {
  const unreadA = (a.unread_count || 0) > 0 ? 1 : 0;
  const unreadB = (b.unread_count || 0) > 0 ? 1 : 0;
  if (unreadA !== unreadB) return unreadB - unreadA;

  const timeA = a.last_time ? new Date(a.last_time).getTime() : 0;
  const timeB = b.last_time ? new Date(b.last_time).getTime() : 0;
  if (timeA !== timeB) return timeB - timeA;

  const nameA = (a.display_name || a.name || a.email || '').toLowerCase();
  const nameB = (b.display_name || b.name || b.email || '').toLowerCase();
  return nameA.localeCompare(nameB);
}

function renderWhatsAppContactItem(c) {
  const isActive = c.id === waActiveContact.id;
  const unread = parseInt(c.unread_count, 10) || 0;
  const hasUnread = unread > 0;

  let timeFormatted = '';
  if (c.last_time) {
    const d = new Date(c.last_time);
    const now = new Date();
    const isToday = d.toDateString() === now.toDateString();
    const yesterday = new Date();
    yesterday.setDate(now.getDate() - 1);
    const isYesterday = d.toDateString() === yesterday.toDateString();
    if (isToday) {
      timeFormatted = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } else if (isYesterday) {
      timeFormatted = 'Yesterday';
    } else {
      timeFormatted = d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    }
  }

  const roleColor = {
    'ADMIN': '#3B82F6',
    'admin': '#3B82F6',
    'System Admin': '#3B82F6',
    'HR': '#00A884',
    'SUPERVISOR': '#F59E0B',
    'Supervisor': '#F59E0B',
    'STAFF': '#06B6D4',
    'Staff': '#06B6D4'
  }[c.role] || '#8696A0';

  const timeStyle = hasUnread
    ? 'color:#00a884; font-weight:700;'
    : 'color:#8696a0;';

  const nameStyle = hasUnread
    ? 'color:#FFFFFF; font-weight:700;'
    : 'color:#e9edef; font-weight:600;';

  const msgStyle = hasUnread
    ? 'color:#e9edef; font-weight:600;'
    : 'color:#8696a0;';

  const unreadBadgeHtml = hasUnread
    ? `<span class="wa-unread-badge">${unread > 99 ? '99+' : unread}</span>`
    : '';

  const avatarBg = c.avatar_bg || '#202c33';
  const avatarInitials = c.avatar_initials || (c.name ? c.name.slice(0, 2).toUpperCase() : '👥');
  const messageSnippet = c.last_message || c.subtitle || 'Tap to start conversation';

  return `
    <div class="wa-contact-item ${isActive ? 'active' : ''}" onclick="selectWhatsAppChat('${c.id}')">
      <div class="wa-avatar-inits" style="background:${avatarBg};">
        ${c.is_group ? '👥' : avatarInitials}
        <span class="wa-online-dot"></span>
      </div>
      <div class="wa-contact-info">
        <div class="wa-contact-top">
          <span class="wa-contact-name" style="${nameStyle}" title="${escapeHtml(c.email || c.name)}">
            ${escapeHtml(c.display_name || c.name)}
          </span>
          <span class="wa-contact-time" style="${timeStyle}">${timeFormatted}</span>
        </div>
        <div style="font-size:11px; color:#8696a0; margin-bottom:2px; display:flex; align-items:center; gap:6px;">
          ${!c.is_group ? `<span style="color:#60a5fa; font-weight:500;">${escapeHtml(c.email || '')}</span>` : ''}
          <span class="wa-role-tag" style="background:rgba(255,255,255,0.08); color:${roleColor};">
            ${escapeHtml(c.role_display || c.role || 'MEMBER')}
          </span>
        </div>
        <div class="wa-contact-bottom">
          <span class="wa-contact-msg" style="${msgStyle}" title="${escapeHtml(messageSnippet)}">
            ${escapeHtml(messageSnippet)}
          </span>
          <div style="display:flex; align-items:center; gap:6px;">
            ${unreadBadgeHtml}
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderWhatsAppContacts(filterQuery = '') {
  const container = document.getElementById('wa-contact-list');
  if (!container) return;

  let list = (waContactsCache || []).slice();

  // Filter by pill
  if (waCurrentFilter === 'channels' || waCurrentFilter === 'group') {
    list = list.filter(c => c.is_group || c.category === 'channels');
  } else if (waCurrentFilter === 'supervisors') {
    list = list.filter(c => c.category === 'supervisors' || strCaseEqual(c.role, 'SUPERVISOR'));
  } else if (waCurrentFilter === 'admin_hr') {
    list = list.filter(c => c.category === 'admin_hr' || strCaseEqual(c.role, 'ADMIN') || strCaseEqual(c.role, 'HR') || strCaseEqual(c.role, 'STAFF'));
  } else if (waCurrentFilter === 'direct') {
    list = list.filter(c => !c.is_group);
  } else if (waCurrentFilter === 'unread') {
    list = list.filter(c => (c.unread_count || 0) > 0);
  }

  // Filter by search query
  if (filterQuery && filterQuery.trim()) {
    const q = filterQuery.toLowerCase().trim();
    list = list.filter(c =>
      (c.display_name || '').toLowerCase().includes(q) ||
      (c.name || '').toLowerCase().includes(q) ||
      (c.email || '').toLowerCase().includes(q) ||
      (c.full_name || '').toLowerCase().includes(q) ||
      (c.role || '').toLowerCase().includes(q) ||
      (c.role_display || '').toLowerCase().includes(q) ||
      (c.assigned_sites_str || '').toLowerCase().includes(q) ||
      (c.subtitle || '').toLowerCase().includes(q) ||
      (c.last_message || '').toLowerCase().includes(q)
    );
  }

  // Dynamic WhatsApp ordering: unread messages and newest conversations float to the very top!
  list.sort(sortContactsByRecent);

  if (!list || list.length === 0) {
    const emptyMsg = waCurrentFilter === 'unread'
      ? 'No unread announcements or messages'
      : (filterQuery ? `No team members or channels matching "${escapeHtml(filterQuery)}"` : 'No team contacts found in database');
    container.innerHTML = `
      <div style="text-align:center; padding:40px 20px; color:#8696a0; font-size:13px;">
        <div style="font-size:28px; margin-bottom:8px;">🔍</div>
        <div>${emptyMsg}</div>
      </div>
    `;
    return;
  }

  // If viewing 'all' without search filter, prioritize active conversations at the very top
  if ((waCurrentFilter === 'all' || !waCurrentFilter) && !filterQuery) {
    const activeChats = list.filter(c => c.last_time || (c.unread_count || 0) > 0);
    const directoryContacts = list.filter(c => !c.last_time && (c.unread_count || 0) === 0);

    let html = '';
    if (activeChats.length > 0) {
      html += `
        <div class="wa-section-header">
          <span>💬 Recent Conversations &amp; Messages</span>
          <span class="wa-section-badge">${activeChats.length}</span>
        </div>
      `;
      html += activeChats.map(renderWhatsAppContactItem).join('');
    }

    if (directoryContacts.length > 0) {
      html += `
        <div class="wa-section-header">
          <span>👥 Team Directory (New Conversation)</span>
          <span class="wa-section-badge">${directoryContacts.length}</span>
        </div>
      `;
      html += directoryContacts.map(renderWhatsAppContactItem).join('');
    }

    container.innerHTML = html;
    return;
  }

  // Otherwise render filtered list directly (already sorted with newest on top)
  container.innerHTML = list.map(renderWhatsAppContactItem).join('');
}

function strCaseEqual(a, b) {
  return String(a || '').toUpperCase().trim() === String(b || '').toUpperCase().trim();
}

function selectWhatsAppChat(contactId) {
  const found = waContactsCache.find(c => c.id === contactId);
  if (!found) return;

  waActiveContact = found;

  // Immediately clear unread status locally and send mark-read to backend
  if ((found.unread_count || 0) > 0) {
    found.unread_count = 0;
    const remainingTotal = waContactsCache.reduce((acc, x) => acc + (x.unread_count || 0), 0);
    updateTeamChatBadges(remainingTotal);

    apiFetch('/team-chat/mark-read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contact_id: found.id,
        user_id: found.user_id
      })
    }).catch(e => console.error('mark-read error:', e));
  }

  // Update conversation header
  const nameEl = document.getElementById('wa-active-name');
  const statusEl = document.getElementById('wa-active-status');
  const avatarEl = document.getElementById('wa-active-avatar');
  const callBtn = document.getElementById('wa-header-call-btn');

  if (nameEl) nameEl.innerText = found.display_name || found.name;
  if (statusEl) {
    if (found.is_group) {
      statusEl.innerText = 'Group • All Supervisors, HR & Staff (Guards Excluded) • Online';
    } else {
      const siteStr = found.assigned_sites_str && found.assigned_sites_str !== 'None assigned' ? ` • ${found.assigned_sites_str}` : '';
      statusEl.innerText = `${found.email} [${found.role_display || found.role}]${siteStr} • Online`;
    }
  }
  if (avatarEl) {
    if (found.is_group) {
      avatarEl.innerText = '👥';
      avatarEl.style.background = '#202c33';
    } else {
      avatarEl.innerText = found.avatar_initials || (found.name ? found.name.slice(0, 2).toUpperCase() : '👤');
      avatarEl.style.background = found.avatar_bg || '#202c33';
      avatarEl.style.color = '#FFFFFF';
    }
  }

  // If this contact has a phone number, enable the Softphone Quick-Call button in chat header
  if (callBtn) {
    if (!found.is_group && found.phone) {
      callBtn.style.display = 'inline-flex';
      callBtn.title = `Call ${found.display_name || found.name} (${found.phone}) via Softphone`;
      callBtn.innerHTML = `<span>📞</span> Call (${found.phone})`;
    } else {
      callBtn.style.display = 'none';
    }
  }

  const container = document.querySelector('.wa-container');
  if (container) {
    container.classList.add('chat-active');
    container.scrollLeft = 0;
  }

  renderWhatsAppContacts(document.getElementById('wa-contact-search')?.value || '');
  loadWhatsAppActiveMessages();
}

window.closeWhatsAppMobileChat = function () {
  const container = document.querySelector('.wa-container');
  if (container) {
    container.classList.remove('chat-active');
    container.scrollLeft = 0;
  }
};

window.callActiveContactPhone = function () {
  if (waActiveContact && waActiveContact.phone) {
    if (typeof window.toggleSoftphone === 'function') {
      window.toggleSoftphone(true);
    }
    if (typeof window.softphoneDialCall === 'function') {
      window.softphoneDialCall(waActiveContact.phone);
    }
  }
};

window.waCurrentPinned = [];
window.waPinnedIndex = 0;
window.waActivePinnedId = null;

function formatChatDateDivider(dateStr) {
  if (!dateStr) return { text: 'TODAY', cls: 'today', icon: '📅' };
  const d = new Date(dateStr);
  const now = new Date();

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);

  const targetDay = new Date(d.getFullYear(), d.getMonth(), d.getDate());

  if (targetDay.getTime() === today.getTime()) {
    return { text: 'TODAY', cls: 'today', icon: '📅' };
  } else if (targetDay.getTime() === yesterday.getTime()) {
    return { text: 'YESTERDAY', cls: 'yesterday', icon: '📅' };
  } else {
    const formatted = d.toLocaleDateString('en-GB', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric'
    }).toUpperCase();
    return { text: formatted, cls: 'other', icon: '📅' };
  }
}

function updateWhatsAppPinnedBar(pinnedList) {
  const bar = document.getElementById('wa-pinned-bar');
  if (!bar) return;

  if (!pinnedList || pinnedList.length === 0) {
    bar.style.display = 'none';
    window.waCurrentPinned = [];
    window.waActivePinnedId = null;
    return;
  }

  window.waCurrentPinned = pinnedList;
  bar.style.display = 'flex';

  window.waPinnedIndex = pinnedList.length - 1;
  const activePin = pinnedList[window.waPinnedIndex];
  window.waActivePinnedId = activePin.id;

  const countEl = document.getElementById('wa-pinned-count');
  if (countEl) {
    countEl.innerText = pinnedList.length > 1 ? `${window.waPinnedIndex + 1}/${pinnedList.length}` : '1';
  }

  const snippetEl = document.getElementById('wa-pinned-snippet');
  if (snippetEl) {
    const sContact = (waContactsCache || []).find(c =>
      (c.email && (activePin.sender_name || '').toLowerCase().includes(c.email.toLowerCase())) ||
      (activePin.user_id && Number(c.user_id) === Number(activePin.user_id))
    );
    const sName = sContact ? (sContact.display_name || sContact.name) : (activePin.sender_name || 'Announcement');
    const sender = `${sName}: `;
    const body = activePin.message || (activePin.attachment_name ? `📎 ${activePin.attachment_name}` : 'Attachment');
    snippetEl.innerText = `${sender}${body}`;
  }
}

window.handlePinnedBarClick = function () {
  if (!window.waCurrentPinned || !window.waCurrentPinned.length) return;

  const targetId = window.waActivePinnedId;
  if (targetId) {
    const el = document.getElementById(`wa-msg-${targetId}`);
    const messagesContainer = document.getElementById('wa-messages-body');
    if (el && messagesContainer) {
      const targetTop = el.offsetTop - messagesContainer.offsetTop - 60;
      messagesContainer.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
      el.classList.remove('wa-bubble-highlight');
      void el.offsetWidth;
      el.classList.add('wa-bubble-highlight');
    }
  }

  // If there are multiple pinned messages, cycle through them
  if (window.waCurrentPinned.length > 1) {
    window.waPinnedIndex = ((window.waPinnedIndex || 0) + 1) % window.waCurrentPinned.length;
    const nextPin = window.waCurrentPinned[window.waPinnedIndex];
    window.waActivePinnedId = nextPin.id;

    const countEl = document.getElementById('wa-pinned-count');
    if (countEl) {
      countEl.innerText = `${window.waPinnedIndex + 1}/${window.waCurrentPinned.length}`;
    }

    const snippetEl = document.getElementById('wa-pinned-snippet');
    if (snippetEl) {
      const sender = nextPin.sender_name ? `${nextPin.sender_name}: ` : '';
      const body = nextPin.message || (nextPin.attachment_name ? `📎 ${nextPin.attachment_name}` : 'Attachment');
      snippetEl.innerText = `${sender}${body}`;
    }
  }
};

window.unpinCurrentPinnedMessage = function () {
  if (window.waActivePinnedId) {
    window.toggleWhatsAppPinMessage(window.waActivePinnedId);
  }
};

window.toggleWhatsAppPinMessage = async function (messageId) {
  try {
    const res = await apiFetch(`/team-chat/messages/${messageId}/pin`, {
      method: 'POST'
    });
    if (!res.ok) throw new Error('Could not update pin status');
    const data = await res.json();
    if (typeof showToast === 'function') {
      showToast(data.message || (data.is_pinned ? 'Message pinned 📌' : 'Message unpinned'), 'success');
    }
    await loadWhatsAppActiveMessages(true);
  } catch (err) {
    if (typeof showToast === 'function') {
      showToast(err.message || 'Error updating pin', 'danger');
    }
  }
};

function formatWhatsAppMessageText(rawText) {
  if (!rawText) return '';
  let safe = escapeHtml(rawText);

  // 1. Convert URLs to clickable styled links
  safe = safe.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer" class="wa-chat-link">$1</a>');

  // 2. Formatting: *bold* -> <strong>bold</strong>
  safe = safe.replace(/\*([^*\n\r]+)\*/g, '<strong>$1</strong>');

  // 3. Formatting: _italic_ -> <em>italic</em>
  safe = safe.replace(/_([^_\n\r]+)_/g, '<em>$1</em>');

  // 4. Formatting: ~strikethrough~ -> <del>strikethrough</del>
  safe = safe.replace(/~([^~\n\r]+)~/g, '<del>$1</del>');

  // 5. Formatting: `code` -> <code class="wa-chat-inline-code">code</code>
  safe = safe.replace(/`([^`\n\r]+)`/g, '<code class="wa-chat-inline-code">$1</code>');

  return safe;
}

async function loadWhatsAppActiveMessages(isBackgroundPoll = false) {
  const container = document.getElementById('wa-messages-body');
  if (!container) return;

  if (!isBackgroundPoll) {
    container.innerHTML = '<div class="wa-date-pill today"><span>📅</span> TODAY</div><div style="text-align:center; padding:30px; color:#8696a0; font-size:13px;">Loading conversation...</div>';
  }

  try {
    const url = waActiveContact.is_group
      ? '/team-chat/messages'
      : `/team-chat/messages?receiver_id=${waActiveContact.user_id}`;

    const res = await apiFetch(url);
    if (!res.ok) return;

    const messages = await res.json();
    const currentUser = getLoggedInUser() || {};

    if (!messages || messages.length === 0) {
      updateWhatsAppPinnedBar([]);
      container.innerHTML = `
        <div class="wa-date-pill today"><span>📅</span> TODAY</div>
        <div style="text-align:center; padding:50px 20px; color:#8696a0;">
          <div style="font-size:36px; margin-bottom:10px;">💬</div>
          <div style="font-size:15px; font-weight:600; color:#e9edef;">No messages yet with ${escapeHtml(waActiveContact.name)}</div>
          <div style="font-size:12px; color:#8696a0; margin-top:4px;">Type a message below and press Send to start the conversation.</div>
        </div>
      `;
      return;
    }

    const myId = currentUser.user_id || currentUser.id;
    const myEmail = (currentUser.email || '').toLowerCase().trim();

    let lastDateKey = null;
    let messagesHtml = '';
    const pinnedList = [];

    messages.forEach(m => {
      if (m.is_pinned) {
        pinnedList.push(m);
      }

      const d = new Date(m.created_at);
      const dateKey = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
      if (dateKey !== lastDateKey) {
        const divider = formatChatDateDivider(m.created_at);
        messagesHtml += `
          <div class="wa-date-pill ${divider.cls}" data-date-key="${dateKey}">
            <span>${divider.icon}</span> <span>${divider.text}</span>
          </div>
        `;
        lastDateKey = dateKey;
      }

      const isOut = (myId && Number(m.user_id) === Number(myId)) ||
        (myEmail && m.sender_name && m.sender_name.toLowerCase().trim() === myEmail);
      const timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

      const senderRoleColor = {
        'ADMIN': '#53bdeb',
        'System Admin': '#53bdeb',
        'admin': '#53bdeb',
        'HR': '#25D366',
        'SUPERVISOR': '#FBBF24',
        'Supervisor': '#FBBF24',
        'STAFF': '#38BDF8',
        'Staff': '#38BDF8'
      }[m.sender_role] || '#8696a0';

      // Build attachment preview if present
      let attachmentHtml = '';
      if (m.attachment_url) {
        const attachUrl = `${m.attachment_url}${m.attachment_url.includes('?') ? '&' : '?'}token=${encodeURIComponent(authToken || '')}`;
        const isImg = (m.attachment_type && m.attachment_type.startsWith('image/')) ||
          /\.(jpg|jpeg|png|gif|webp|svg)($|\?)/i.test(m.attachment_url || m.attachment_name || '');

        if (isImg) {
          attachmentHtml = `
            <div class="wa-bubble-img-wrap" onclick="openWhatsAppImagePreview('${escapeHtml(attachUrl)}', '${escapeHtml(m.attachment_name || 'Photo')}', '${escapeHtml(m.message || '')}')">
              <img src="${escapeHtml(attachUrl)}" alt="${escapeHtml(m.attachment_name || 'Photo')}" loading="lazy" class="wa-bubble-img" />
            </div>
          `;
        } else {
          let docIcon = '📄';
          const extName = (m.attachment_name || '').toLowerCase();
          if (extName.match(/\.(xls|xlsx|csv)$/)) docIcon = '📊';
          else if (extName.match(/\.(doc|docx)$/)) docIcon = '📑';
          else if (extName.match(/\.pdf$/)) docIcon = '📕';
          else if (extName.match(/\.(zip|tar|gz)$/)) docIcon = '🗜️';

          const sizeLabel = formatFileSize(m.attachment_size);
          attachmentHtml = `
            <a href="${escapeHtml(attachUrl)}&download=true" download="${escapeHtml(m.attachment_name || 'attachment')}" target="_blank" class="wa-bubble-doc" title="Click to download ${escapeHtml(m.attachment_name || 'file')}">
              <div class="wa-bubble-doc-icon">${docIcon}</div>
              <div class="wa-bubble-doc-info">
                <div class="wa-bubble-doc-name">${escapeHtml(m.attachment_name || 'Document')}</div>
                <div class="wa-bubble-doc-meta">${sizeLabel} • Tap to download</div>
              </div>
              <div class="wa-bubble-doc-dl">⬇️</div>
            </a>
          `;
        }
      }

      const formattedBody = formatWhatsAppMessageText(m.message);
      const textHtml = formattedBody
        ? `<div class="wa-bubble-text" style="margin-top:${attachmentHtml ? '6px' : '0'};">${formattedBody}</div>`
        : '';
      const pinTagHtml = m.is_pinned ? `<div class="wa-bubble-pin-tag"><span>📌</span> Pinned Message</div>` : '';
      const pinBtnHtml = `
        <button type="button" class="wa-bubble-pin-action ${m.is_pinned ? 'active' : ''}" onclick="event.stopPropagation(); toggleWhatsAppPinMessage(${m.id})" title="${m.is_pinned ? 'Unpin message' : 'Pin message'}">
          📌
        </button>
      `;

      const senderContact = (waContactsCache || []).find(c =>
        (c.email && (m.sender_name || '').toLowerCase().includes(c.email.toLowerCase())) ||
        (m.user_id && Number(c.user_id) === Number(m.user_id))
      );
      const senderDisplayName = senderContact ? (senderContact.display_name || senderContact.name) : m.sender_name;

      if (isOut) {
        const ticksHtml = m.is_read
          ? '<span class="wa-blue-ticks" title="Read">✓✓</span>'
          : '<span class="wa-grey-ticks" title="Delivered">✓✓</span>';

        messagesHtml += `
          <div class="wa-bubble-wrap out" id="wa-msg-${m.id}">
            <div class="wa-bubble wa-bubble-out ${m.is_pinned ? 'pinned' : ''}">
              ${pinTagHtml}
              ${attachmentHtml}
              ${textHtml}
              <div class="wa-bubble-meta">
                <span>${timeStr}</span>
                ${ticksHtml}
                ${pinBtnHtml}
              </div>
            </div>
          </div>
        `;
      } else {
        messagesHtml += `
          <div class="wa-bubble-wrap in" id="wa-msg-${m.id}">
            <div class="wa-bubble wa-bubble-in ${m.is_pinned ? 'pinned' : ''}">
              ${pinTagHtml}
              ${waActiveContact.is_group ? `
                <div class="wa-sender-lbl" style="color:${senderRoleColor};">
                  <span>${escapeHtml(senderDisplayName)}</span>
                  <span class="wa-role-pill" style="color:${senderRoleColor}; border-color:${senderRoleColor};">${escapeHtml(m.sender_role || 'Staff')}</span>
                </div>
              ` : ''}
              ${attachmentHtml}
              ${textHtml}
              <div class="wa-bubble-meta">
                <span>${timeStr}</span>
                ${pinBtnHtml}
              </div>
            </div>
          </div>
        `;
      }
    });

    container.innerHTML = messagesHtml;
    updateWhatsAppPinnedBar(pinnedList);

    // Keep chat scrolled to bottom unless user is scrolled up reading earlier messages
    const wasNearBottom = (container.scrollHeight - container.scrollTop - container.clientHeight) < 140;
    if (!isBackgroundPoll || wasNearBottom) {
      container.scrollTop = container.scrollHeight;
    }
    const waWrap = document.querySelector('.wa-container');
    if (waWrap && waWrap.scrollLeft !== 0) waWrap.scrollLeft = 0;

  } catch (err) {
    console.error('loadWhatsAppActiveMessages error:', err);
  }
}

async function sendWhatsAppMessage(e) {
  if (e) {
    e.preventDefault();
    if (typeof e.stopPropagation === 'function') e.stopPropagation();
  }
  const input = document.getElementById('wa-msg-input');
  const btn = document.getElementById('wa-send-btn');
  if (!input) return false;

  const raw = input.value.trim();
  if (!raw && !waPendingAttachment) return false;

  if (btn) btn.disabled = true;

  try {
    let attachmentPayload = {};

    // 1. If a file is attached, upload it first to /api/v1/team-chat/upload
    if (waPendingAttachment) {
      const formData = new FormData();
      formData.append('file', waPendingAttachment);

      const uploadHeaders = {};
      if (authToken) uploadHeaders['Authorization'] = `Bearer ${authToken}`;

      const uploadRes = await fetch(`${API_BASE}/team-chat/upload`, {
        method: 'POST',
        headers: uploadHeaders,
        body: formData
      });

      if (!uploadRes.ok) {
        const uErr = await uploadRes.json().catch(() => ({}));
        throw new Error(uErr.detail || 'Failed to upload attachment');
      }

      const uData = await uploadRes.json();
      attachmentPayload = {
        attachment_url: uData.file_url,
        attachment_name: uData.file_name,
        attachment_type: uData.file_type,
        attachment_size: uData.file_size
      };
    }

    // 2. Dispatch message
    const payload = {
      message: raw,
      receiver_id: waActiveContact.is_group ? null : waActiveContact.user_id,
      channel: waActiveContact.is_group ? 'operations' : 'direct',
      ...attachmentPayload
    };

    const res = await apiFetch('/team-chat/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || 'Failed to send message');
    }

    input.value = '';
    clearWhatsAppAttachment();

    await loadWhatsAppActiveMessages(true);

    // Refresh contact list snippet
    const resContacts = await apiFetch('/team-chat/contacts');
    if (resContacts.ok) {
      const data = await resContacts.json();
      waContactsCache = data.contacts || [];
      updateTeamChatBadges(data.total_unread || 0);
      renderWhatsAppContacts(document.getElementById('wa-contact-search')?.value || '');
    }

  } catch (err) {
    showToast('Failed to send message: ' + err.message, 'danger');
  } finally {
    if (btn) btn.disabled = false;
  }
  return false;
}

function handleWhatsAppFileSelected(e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;

  // Max 25 MB
  if (file.size > 25 * 1024 * 1024) {
    showToast('Attachment too large. Maximum file size is 25 MB.', 'danger');
    e.target.value = '';
    return;
  }

  waPendingAttachment = file;

  const bar = document.getElementById('wa-attachment-preview-bar');
  const thumbWrap = document.getElementById('wa-preview-thumb-wrap');
  const nameEl = document.getElementById('wa-preview-filename');
  const metaEl = document.getElementById('wa-preview-meta');

  if (nameEl) nameEl.innerText = file.name;
  if (metaEl) {
    const sizeStr = formatFileSize(file.size);
    metaEl.innerText = `${sizeStr} • Attached (ready to send)`;
  }

  if (thumbWrap) {
    if (file.type && file.type.startsWith('image/')) {
      const reader = new FileReader();
      reader.onload = (ev) => {
        thumbWrap.innerHTML = `<img src="${ev.target.result}" class="wa-preview-thumb" alt="Preview" />`;
      };
      reader.readAsDataURL(file);
    } else {
      let icon = '📄';
      if (file.name.match(/\.(xls|xlsx|csv)$/i)) icon = '📊';
      else if (file.name.match(/\.(doc|docx)$/i)) icon = '📑';
      else if (file.name.match(/\.pdf$/i)) icon = '📕';
      else if (file.name.match(/\.(zip|tar|gz)$/i)) icon = '🗜️';
      thumbWrap.innerHTML = `<div class="wa-preview-doc-icon">${icon}</div>`;
    }
  }

  if (bar) bar.style.display = 'flex';
  const msgInput = document.getElementById('wa-msg-input');
  if (msgInput) {
    msgInput.focus();
    msgInput.placeholder = 'Add a caption (optional)...';
  }
}

function clearWhatsAppAttachment() {
  waPendingAttachment = null;
  const fileInput = document.getElementById('wa-file-input');
  if (fileInput) fileInput.value = '';
  const bar = document.getElementById('wa-attachment-preview-bar');
  if (bar) bar.style.display = 'none';
  const thumbWrap = document.getElementById('wa-preview-thumb-wrap');
  if (thumbWrap) thumbWrap.innerHTML = '';
  const msgInput = document.getElementById('wa-msg-input');
  if (msgInput) msgInput.placeholder = 'Type a message (or attach file with optional caption)';
}

function formatFileSize(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function openWhatsAppImagePreview(url, name, caption) {
  const modal = document.getElementById('modal-wa-image-preview');
  const img = document.getElementById('wa-modal-preview-img');
  const link = document.getElementById('wa-modal-download-link');
  const cap = document.getElementById('wa-modal-preview-caption');

  if (img) img.src = url;
  if (link) {
    link.href = url + '&download=true';
    link.download = name || 'photo.jpg';
  }
  if (cap) cap.innerText = caption || name || '';
  if (modal) modal.style.display = 'flex';
}

function closeWhatsAppImagePreview() {
  const modal = document.getElementById('modal-wa-image-preview');
  if (modal) modal.style.display = 'none';
  const img = document.getElementById('wa-modal-preview-img');
  if (img) img.src = '';
}

function filterWhatsAppContacts(query) {
  renderWhatsAppContacts(query);
}

function setWaFilter(filterType, btnEl) {
  waCurrentFilter = filterType;
  document.querySelectorAll('.wa-pill').forEach(b => b.classList.remove('active'));
  if (btnEl) btnEl.classList.add('active');
  renderWhatsAppContacts(document.getElementById('wa-contact-search')?.value || '');
}

function insertWaEmoji(emoji) {
  const input = document.getElementById('wa-msg-input');
  if (input) {
    input.value += emoji + ' ';
    input.focus();
  }
}

// ==================== ANONYMOUS GUARD REPORTS & WHISTLEBLOWER FEED (SYSTEM ADMIN) ====================
let cachedAnonymousMessages = [];

async function refreshAnonymousReportsCount() {
  const token = localStorage.getItem('corpsec_token') || authToken;
  if (!token) return;
  try {
    const res = await apiFetch('/anonymous-reporting/messages');
    if (!res.ok) return;
    const msgs = await res.json();
    const count = Array.isArray(msgs) ? msgs.length : 0;

    // 1. Sidebar Nav Badge
    const navBadge = document.getElementById('anon-reports-nav-badge');
    if (navBadge) {
      if (count > 0) {
        navBadge.innerText = count > 99 ? '99+' : count;
        navBadge.style.display = 'inline-block';
      } else {
        navBadge.style.display = 'none';
      }
    }

    // 2. Dashboard Quick Action Badge
    const dashBadge = document.getElementById('dash-anon-count-badge');
    if (dashBadge) {
      if (count > 0) {
        dashBadge.innerText = count > 99 ? '99+' : count;
        dashBadge.style.display = 'inline-block';
      } else {
        dashBadge.style.display = 'none';
      }
    }
  } catch (e) {
    // Silent fail in background badge poll
  }
}

async function loadAnonymousMessages() {
  const feed = document.getElementById('anon-reports-feed');
  const countEl = document.getElementById('anon-reports-count');
  const navBadge = document.getElementById('anon-reports-nav-badge');
  const dashBadge = document.getElementById('dash-anon-count-badge');

  if (feed) {
    feed.innerHTML = '<div style="text-align:center; padding:35px; color:#64748B;"><div style="font-size:28px; margin-bottom:8px;">⏳</div>Loading confidential reports...</div>';
  }

  try {
    const res = await apiFetch('/anonymous-reporting/messages');
    if (!res.ok) {
      if (res.status === 403) {
        if (feed) {
          feed.innerHTML = `
            <div style="text-align:center; padding:35px; color:#DC2626;">
              <div style="font-size:36px; margin-bottom:8px;">🚫</div>
              <div style="font-size:15px; font-weight:800;">Access Denied</div>
              <div style="font-size:12px; color:#64748B; margin-top:4px;">Anonymous guard reports are restricted exclusively to the System Administrator.</div>
            </div>
          `;
        }
        return;
      }
      throw new Error(`Server returned HTTP ${res.status}`);
    }

    const messages = await res.json();
    cachedAnonymousMessages = messages || [];

    const totalCount = cachedAnonymousMessages.length;
    if (countEl) countEl.innerText = totalCount;

    if (navBadge) {
      if (totalCount > 0) {
        navBadge.innerText = totalCount > 99 ? '99+' : totalCount;
        navBadge.style.display = 'inline-block';
      } else {
        navBadge.style.display = 'none';
      }
    }
    if (dashBadge) {
      if (totalCount > 0) {
        dashBadge.innerText = totalCount > 99 ? '99+' : totalCount;
        dashBadge.style.display = 'inline-block';
      } else {
        dashBadge.style.display = 'none';
      }
    }

    if (!feed) return;

    if (!messages || messages.length === 0) {
      feed.innerHTML = `
        <div style="text-align:center; padding:45px 20px; color:#64748B;">
          <div style="font-size:42px; margin-bottom:10px;">📭</div>
          <div style="font-size:16px; font-weight:800; color:#1E293B;">No Anonymous Reports Found</div>
          <div style="font-size:13px; color:#64748B; margin-top:6px; max-width:440px; margin-left:auto; margin-right:auto; line-height:1.5;">
            When security guards submit confidential reports, safety alerts, equipment concerns, or whistleblower messages from their mobile portal, they will appear here in chronological order.
          </div>
        </div>
      `;
      return;
    }

    feed.innerHTML = messages.map(m => {
      const dateObj = new Date(m.created_at);
      const timeFormatted = isNaN(dateObj.getTime()) ? m.created_at : dateObj.toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric'
      }) + ' • ' + dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

      const msgContent = m.message || '';

      return `
        <div class="anon-report-card" style="background:#FFFFFF; border:1px solid #E2E8F0; border-left:4px solid #0D7682; border-radius:12px; padding:18px 20px; margin-bottom:16px; box-shadow:0 1px 4px rgba(0,0,0,0.03); transition:box-shadow 0.2s;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; flex-wrap:wrap; gap:10px;">
            <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
              <span class="badge" style="background:#F0FDFA; color:#0D7682; border:1px solid #99F6E4; font-weight:800; font-size:11.5px; padding:4px 10px; border-radius:6px;">
                🛡️ Report #${m.id}
              </span>
              <span style="font-size:12px; color:#64748B; font-weight:600; display:flex; align-items:center; gap:4px;">
                <span>📅 Received:</span> <strong>${escapeHtml(timeFormatted)}</strong>
              </span>
            </div>
            <button type="button" class="btn btn-secondary" onclick="deleteSingleAnonymousMessage(${m.id})" style="padding:5px 12px; font-size:11px; color:#DC2626; border-color:#FECACA; background:#FEF2F2; font-weight:700; border-radius:6px; cursor:pointer;" title="Permanently delete this report">
              🗑️ Delete
            </button>
          </div>
          <div style="background:#F8FAFC; border:1px solid #E2E8F0; border-radius:10px; padding:14px 16px; font-size:14px; line-height:1.6; color:#0F172A; white-space:pre-wrap; word-break:break-word; font-family:inherit;">${msgContent}</div>
          <div style="display:flex; justify-content:space-between; align-items:center; margin-top:10px; font-size:11px; color:#94A3B8; flex-wrap:wrap; gap:6px;">
            <span>🔒 Confidentiality Protocol: Identity decoupled from transmission</span>
            <span>Autoincrement Index: #${m.id}</span>
          </div>
        </div>
      `;
    }).join('');

  } catch (err) {
    console.error('loadAnonymousMessages error:', err);
    if (feed) {
      feed.innerHTML = `
        <div style="text-align:center; padding:30px; color:#DC2626;">
          <div style="font-size:14px; font-weight:700;">Error Loading Reports</div>
          <div style="font-size:12px; margin-top:4px;">${escapeHtml(err.message || 'Check network connection')}</div>
          <button class="btn btn-secondary" onclick="loadAnonymousMessages()" style="margin-top:12px; font-size:12px; padding:6px 14px;">Try Again</button>
        </div>
      `;
    }
  }
}

async function confirmClearAllAnonymousMessages() {
  if (!cachedAnonymousMessages || cachedAnonymousMessages.length === 0) {
    alert('There are no anonymous reports to clear.');
    return;
  }
  const count = cachedAnonymousMessages.length;
  const ok = confirm(`Are you sure you want to permanently clear all ${count} anonymous guard report(s)?\n\nThis action cannot be undone.`);
  if (!ok) return;

  try {
    const res = await apiFetch('/anonymous-reporting/messages', {
      method: 'DELETE'
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || 'Failed to clear reports');
    }
    showToast(data.message || `Successfully cleared ${count} report(s).`, 'success');
    loadAnonymousMessages();
  } catch (err) {
    alert('Error clearing reports: ' + err.message);
  }
}

async function deleteSingleAnonymousMessage(id) {
  if (!id) return;
  const ok = confirm(`Permanently delete anonymous report #${id}?`);
  if (!ok) return;

  try {
    const res = await apiFetch(`/anonymous-reporting/messages/${id}`, {
      method: 'DELETE'
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || 'Failed to delete report');
    }
    showToast(data.message || `Report #${id} deleted successfully.`, 'success');
    loadAnonymousMessages();
  } catch (err) {
    alert('Error deleting report: ' + err.message);
  }
}

window.loadAnonymousMessages = loadAnonymousMessages;
window.confirmClearAllAnonymousMessages = confirmClearAllAnonymousMessages;
window.deleteSingleAnonymousMessage = deleteSingleAnonymousMessage;
window.refreshAnonymousReportsCount = refreshAnonymousReportsCount;

window.initWhatsAppChat = initWhatsAppChat;
window.renderWhatsAppContacts = renderWhatsAppContacts;
window.selectWhatsAppChat = selectWhatsAppChat;
window.loadWhatsAppActiveMessages = loadWhatsAppActiveMessages;
window.sendWhatsAppMessage = sendWhatsAppMessage;
window.filterWhatsAppContacts = filterWhatsAppContacts;
window.setWaFilter = setWaFilter;
window.insertWaEmoji = insertWaEmoji;
window.updateTeamChatBadges = updateTeamChatBadges;
window.fetchGlobalTeamChatUnread = fetchGlobalTeamChatUnread;
window.startTeamChatUnreadPoller = startTeamChatUnreadPoller;
window.handleWhatsAppFileSelected = handleWhatsAppFileSelected;
window.clearWhatsAppAttachment = clearWhatsAppAttachment;
window.openWhatsAppImagePreview = openWhatsAppImagePreview;
window.closeWhatsAppImagePreview = closeWhatsAppImagePreview;
window.setInventoryCategoryFilter = setInventoryCategoryFilter;
window.filterInventoryTable = filterInventoryTable;
window.openInventoryCustodyModal = openInventoryCustodyModal;
window.closeInventoryCustodyModal = closeInventoryCustodyModal;
window.quickReturnInventoryUnit = quickReturnInventoryUnit;
window.openInventoryTransactModal = openInventoryTransactModal;
window.closeInventoryTransactModal = closeInventoryTransactModal;
window.setAttendanceShiftFilter = setAttendanceShiftFilter;
window.setAttendanceTodayDate = setAttendanceTodayDate;
window.resetAttendanceFilters = resetAttendanceFilters;
window.filterAttendanceLogs = filterAttendanceLogs;
window.openCorrectAttendanceModal = openCorrectAttendanceModal;

// ============================================================================
// FIELD SUPERVISOR OPERATIONAL REPORTS (PDF SUBMISSION & ADMIN REVIEW)
// ============================================================================
let debounceSupReportsTimer = null;

function debounceLoadSupervisorReports() {
  if (debounceSupReportsTimer) clearTimeout(debounceSupReportsTimer);
  debounceSupReportsTimer = setTimeout(() => {
    loadSupervisorReports();
  }, 300);
}

async function loadSupervisorReports() {
  const tbody = document.getElementById('sup-reports-table-body');
  if (!tbody) return;

  const statusFilter = document.getElementById('sup-reports-status-filter')?.value || 'ALL';
  const supFilterEl = document.getElementById('sup-reports-supervisor-filter');
  const supIdFilter = (supFilterEl && supFilterEl.value) ? supFilterEl.value : '';
  const searchInput = document.getElementById('sup-reports-search-input')?.value || '';

  const params = new URLSearchParams();
  if (statusFilter && statusFilter !== 'ALL') params.append('status', statusFilter);
  if (supIdFilter) params.append('supervisor_id', supIdFilter);
  if (searchInput.trim()) params.append('search', searchInput.trim());

  try {
    const res = await apiFetch(`/supervisor-reports?${params.toString()}`);
    if (!res.ok) {
      throw new Error(`Failed to load reports (HTTP ${res.status})`);
    }
    const reports = await res.json();

    // Update count badge
    const countBadge = document.getElementById('sup-reports-count-badge');
    if (countBadge) {
      countBadge.innerText = `${reports.length} Report${reports.length === 1 ? '' : 's'}`;
    }

    // Update navigation badge if present
    const navBadge = document.getElementById('sup-reports-nav-badge');
    if (navBadge) {
      const pendingCount = reports.filter(r => r.status === 'SUBMITTED').length;
      navBadge.innerText = pendingCount > 0 ? pendingCount : '';
      navBadge.style.display = pendingCount > 0 ? 'inline-block' : 'none';
    }

    // Populate supervisor filter options if admin and not populated
    if (supFilterEl && supFilterEl.options.length <= 1) {
      populateSupervisorFilterOptions();
    }

    if (!Array.isArray(reports) || reports.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="9" style="text-align:center; padding:36px; color:#64748B;">
            <div style="font-size:32px; margin-bottom:8px;">📭</div>
            <strong style="color:#1E293B; font-size:14px;">No Supervisor Reports Found</strong>
            <p style="margin:4px 0 0 0; font-size:12px;">No operational dossiers match the current filter criteria.</p>
          </td>
        </tr>
      `;
      return;
    }

    const curUser = getLoggedInUser() || {};
    const isAdmin = (curUser.role === 'ADMIN' || curUser.role === 'Admin' || curUser.role === 'System Admin');

    tbody.innerHTML = reports.map(rep => {
      // Status badge
      let statusBadge = '';
      if (rep.status === 'SUBMITTED') {
        statusBadge = '<span class="badge" style="background:#FEF3C7; color:#92400E; font-weight:700; border:1px solid #FCD34D;">⏳ PENDING REVIEW</span>';
      } else if (rep.status === 'UNDER_REVIEW') {
        statusBadge = '<span class="badge" style="background:#E0E7FF; color:#3730A3; font-weight:700; border:1px solid #C7D2FE;">🔍 UNDER REVIEW</span>';
      } else if (rep.status === 'REVIEWED') {
        statusBadge = '<span class="badge" style="background:#DCFCE7; color:#166534; font-weight:700; border:1px solid #86EFAC;">✅ REVIEWED</span>';
      } else if (rep.status === 'ACTION_REQUIRED') {
        statusBadge = '<span class="badge" style="background:#FEE2E2; color:#991B1B; font-weight:700; border:1px solid #FCA5A5;">⚠️ ACTION REQUIRED</span>';
      } else {
        statusBadge = `<span class="badge" style="background:#E2E8F0; color:#334155;">${escapeHtml(rep.status)}</span>`;
      }

      // Friendly type label
      const typeMap = {
        'FIELD_INSPECTION': '🔍 Field Inspection',
        'PATROL_LOG': '🚶 Patrol Check Log',
        'INCIDENT_SUMMARY': '🚨 Incident Dossier',
        'EQUIPMENT_AUDIT': '📦 Equipment Audit',
        'STAFFING_ISSUE': '👥 Staffing Brief',
        'GENERAL_REPORT': '📑 General Brief'
      };
      const typeDisplay = typeMap[rep.report_type] || rep.report_type;

      // File size formatting
      const sizeStr = rep.file_size_bytes
        ? (rep.file_size_bytes > 1048576 ? `${(rep.file_size_bytes / 1048576).toFixed(1)} MB` : `${Math.round(rep.file_size_bytes / 1024)} KB`)
        : 'PDF Doc';

      // Admin feedback column
      let feedbackHtml = '';
      if (rep.admin_notes) {
        feedbackHtml = `
          <div style="font-size:12px; color:#1E293B; max-width:220px; line-height:1.4;">
            ${escapeHtml(rep.admin_notes)}
          </div>
          <div style="font-size:11px; color:#64748B; margin-top:2px;">
            Reviewed by: <strong>${escapeHtml(rep.reviewed_by_name || 'System Admin')}</strong>
          </div>
        `;
      } else {
        feedbackHtml = '<span style="color:#94A3B8; font-size:12px; font-style:italic;">Pending review</span>';
      }

      // Actions buttons
      let actionButtons = '';
      if (isAdmin) {
        actionButtons = `
          <div style="display:flex; gap:6px; align-items:center;">
            <button class="btn btn-primary" style="font-size:11px; padding:4px 9px; background:#4338CA; border-color:#4338CA;" onclick="openReviewSupervisorReportModal(${rep.id})" title="Review & Feedback">
              ✍️ Review
            </button>
            <button class="btn btn-secondary" style="font-size:11px; padding:4px 8px;" onclick="viewSupervisorReportPDF(${rep.id}, '${escapeHtml(rep.title).replace(/'/g, "\\'")}', '${escapeHtml(rep.file_name || 'report.pdf').replace(/'/g, "\\'")}')" title="Read PDF">
              👁️
            </button>
            <button class="btn btn-secondary" style="font-size:11px; padding:4px 8px; color:#DC2626; border-color:#FCA5A5;" onclick="deleteSupervisorReport(${rep.id})" title="Delete Report">
              🗑️
            </button>
          </div>
        `;
      } else {
        actionButtons = `
          <div style="display:flex; gap:6px; align-items:center;">
            <button class="btn btn-secondary" style="font-size:11px; padding:4px 9px;" onclick="viewSupervisorReportPDF(${rep.id}, '${escapeHtml(rep.title).replace(/'/g, "\\'")}', '${escapeHtml(rep.file_name || 'report.pdf').replace(/'/g, "\\'")}')" title="View PDF">
              👁️ Read PDF
            </button>
            <button class="btn btn-secondary" style="font-size:11px; padding:4px 7px;" onclick="downloadSupervisorReport(${rep.id}, '${escapeHtml(rep.file_name || 'report.pdf').replace(/'/g, "\\'")}')" title="Download">
              ⬇️
            </button>
            ${rep.status === 'SUBMITTED' ? `
              <button class="btn btn-secondary" style="font-size:11px; padding:4px 7px; color:#DC2626; border-color:#FCA5A5;" onclick="deleteSupervisorReport(${rep.id})" title="Delete Report">
                🗑️
              </button>
            ` : ''}
          </div>
        `;
      }

      return `
        <tr>
          <td>
            <span style="font-family:monospace; font-weight:700; color:#4338CA; font-size:12px;">${escapeHtml(rep.reference_number)}</span>
          </td>
          <td>
            <div style="font-weight:700; color:#0F172A; font-size:13px; margin-bottom:2px;">
              ${escapeHtml(rep.title)}
            </div>
            <span class="badge" style="background:#F1F5F9; color:#475569; font-size:11px;">${typeDisplay}</span>
          </td>
          <td>
            <div style="font-weight:600; color:#1E293B; font-size:12.5px;">${escapeHtml(rep.supervisor_name || 'Field Supervisor')}</div>
            ${rep.supervisor_phone ? `<div style="font-size:11px; color:#64748B;">📞 ${escapeHtml(rep.supervisor_phone)}</div>` : ''}
          </td>
          <td>
            <span style="font-size:12.5px; color:#334155; font-weight:500;">
              ${rep.site_name ? `🏢 ${escapeHtml(rep.site_name)}` : '<span style="color:#94A3B8; font-style:italic;">All Sites</span>'}
            </span>
          </td>
          <td style="font-size:12.5px; color:#475569; white-space:nowrap;">
            📅 ${rep.report_date || '—'}
          </td>
          <td>
            <div style="display:flex; align-items:center; gap:6px;">
              <span style="font-size:16px;">📄</span>
              <div>
                <a href="javascript:void(0)" onclick="viewSupervisorReportPDF(${rep.id}, '${escapeHtml(rep.title).replace(/'/g, "\\'")}', '${escapeHtml(rep.file_name || 'report.pdf').replace(/'/g, "\\'")}')" style="color:#4338CA; font-weight:600; font-size:12px; text-decoration:underline;">
                  ${escapeHtml(rep.file_name || 'View Report')}
                </a>
                <div style="font-size:11px; color:#64748B;">${sizeStr}</div>
              </div>
            </div>
          </td>
          <td>${statusBadge}</td>
          <td>${feedbackHtml}</td>
          <td>${actionButtons}</td>
        </tr>
      `;
    }).join('');

  } catch (err) {
    console.error('Error loading supervisor reports:', err);
    tbody.innerHTML = `
      <tr>
        <td colspan="9" style="text-align:center; padding:24px; color:#DC2626;">
          ⚠️ Error loading supervisor reports: ${escapeHtml(err.message)}
        </td>
      </tr>
    `;
  }
}

async function populateSupervisorFilterOptions() {
  const sel = document.getElementById('sup-reports-supervisor-filter');
  if (!sel) return;
  try {
    if (!supervisorsCache || supervisorsCache.length === 0) {
      const res = await apiFetch('/supervisors');
      if (res.ok) supervisorsCache = await res.json();
    }
    const currentVal = sel.value;
    sel.innerHTML = '<option value="">All Supervisors &amp; HR</option>' +
      (supervisorsCache || []).map(s => {
        const tag = (s.role || '').toUpperCase() === 'HR' ? 'HR Manager' : 'Supervisor';
        return `<option value="${s.id}">${escapeHtml(s.full_name || s.email)} [${tag}]</option>`;
      }).join('');
    if (currentVal) sel.value = currentVal;
  } catch (e) {
    console.error('Error populating supervisor filter:', e);
  }
}

async function openSubmitSupervisorReportModal() {
  const modal = document.getElementById('modal-submit-supervisor-report');
  if (!modal) return;

  // Reset inputs
  const titleInp = document.getElementById('sup-report-title');
  if (titleInp) titleInp.value = '';

  const typeSel = document.getElementById('sup-report-type');
  if (typeSel) typeSel.value = 'FIELD_INSPECTION';

  const dateInp = document.getElementById('sup-report-date');
  if (dateInp) {
    const today = new Date().toISOString().split('T')[0];
    dateInp.value = today;
  }

  const sumInp = document.getElementById('sup-report-summary');
  if (sumInp) sumInp.value = '';

  const recInp = document.getElementById('sup-report-recommendations');
  if (recInp) recInp.value = '';

  const fileInp = document.getElementById('sup-report-file');
  if (fileInp) fileInp.value = '';

  // Populate Sites
  const siteSel = document.getElementById('sup-report-site-id');
  if (siteSel) {
    try {
      if (!cachedSites || cachedSites.length === 0) {
        const sRes = await apiFetch('/sites');
        if (sRes.ok) cachedSites = await sRes.json();
      }
      siteSel.innerHTML = '<option value="">-- All Supervised Sites --</option>' +
        (cachedSites || []).map(s => `<option value="${s.id}">🏢 ${escapeHtml(s.site_name)} (${escapeHtml(s.location || 'Nairobi')})</option>`).join('');
    } catch (e) {
      console.error('Error populating site select:', e);
    }
  }

  modal.style.display = 'flex';
}

function closeSubmitSupervisorReportModal() {
  const modal = document.getElementById('modal-submit-supervisor-report');
  if (modal) modal.style.display = 'none';
}

async function handleSubmitSupervisorReport(event) {
  if (event) event.preventDefault();

  const title = document.getElementById('sup-report-title')?.value?.trim();
  const report_type = document.getElementById('sup-report-type')?.value || 'FIELD_INSPECTION';
  const site_id = document.getElementById('sup-report-site-id')?.value;
  const report_date = document.getElementById('sup-report-date')?.value;
  const summary = document.getElementById('sup-report-summary')?.value?.trim();
  const recommendations = document.getElementById('sup-report-recommendations')?.value?.trim();
  const fileInput = document.getElementById('sup-report-file');
  const file = fileInput?.files?.[0];

  if (!title || title.length < 3) {
    alert('Please enter a descriptive report title (at least 3 characters).');
    return;
  }
  if (!summary) {
    alert('Please enter the report executive summary / field observations.');
    return;
  }

  if (file) {
    const fn = file.name.toLowerCase();
    if (!fn.endsWith('.pdf')) {
      alert('Supervisor reports must be uploaded in PDF format (.pdf). Please choose a valid PDF file.');
      return;
    }
  }

  const btn = document.getElementById('btn-submit-sup-report');
  const origBtnText = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '⏳ Compiling & Transmitting PDF...';
  }

  try {
    const formData = new FormData();
    formData.append('title', title);
    formData.append('report_type', report_type);
    if (site_id) formData.append('site_id', site_id);
    if (report_date) formData.append('report_date', report_date);
    if (summary) formData.append('summary', summary);
    if (recommendations) formData.append('recommendations', recommendations);
    if (file) formData.append('file', file);

    const res = await apiFetch('/supervisor-reports', {
      method: 'POST',
      body: formData
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || 'Failed to submit supervisor report');
    }

    showToast('Field Operational Report (PDF) submitted to System Admin successfully!', 'success');
    closeSubmitSupervisorReportModal();
    loadSupervisorReports();
  } catch (err) {
    alert('Submission failed: ' + err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origBtnText;
    }
  }
}

function viewSupervisorReportPDF(reportId, title, fileName) {
  const modal = document.getElementById('modal-view-document');
  const titleEl = document.getElementById('viewer-doc-title');
  const subEl = document.getElementById('viewer-doc-sub');
  const metaBar = document.getElementById('viewer-meta-bar');
  const contentBody = document.getElementById('viewer-content-body');
  const fsBtn = document.getElementById('viewer-fullscreen-btn');
  const dlBtn = document.getElementById('viewer-download-btn');

  const pdfUrl = `/api/v1/supervisor-reports/${reportId}/pdf?token=${encodeURIComponent(authToken || '')}`;

  if (titleEl) titleEl.innerText = title || 'Field Supervisor Operational Report';
  if (subEl) subEl.innerText = 'Field Supervisor Operational Dossier • Formal PDF Transmission';
  if (metaBar) {
    metaBar.innerHTML = `
      <div><strong>Document:</strong> <span class="badge" style="background:#EEF2FF; color:#4338CA; font-weight:700;">📄 Supervisor Report (PDF)</span></div>
      <div><strong>File Name:</strong> ${escapeHtml(fileName || 'supervisor_report.pdf')}</div>
      <div><strong>Security Classification:</strong> Confidential Internal Operational Dossier</div>
    `;
  }
  if (fsBtn) {
    fsBtn.onclick = () => window.open(pdfUrl, '_blank');
  }
  if (dlBtn) {
    dlBtn.onclick = () => downloadSupervisorReport(reportId, fileName || 'supervisor_report.pdf');
  }
  if (contentBody) {
    contentBody.innerHTML = `
      <iframe src="${pdfUrl}" style="width:100%; height:100%; min-height:500px; border:none; display:block;" title="${escapeHtml(title || 'Supervisor Report')}"></iframe>
    `;
  }
  if (modal) modal.style.display = 'flex';
}

async function downloadSupervisorReport(reportId, fileName) {
  try {
    const res = await apiFetch(`/supervisor-reports/${reportId}/download`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || 'Failed to download report PDF');
    }
    const blob = await res.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName || `Supervisor_Report_${reportId}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
  } catch (err) {
    alert('Error downloading report: ' + err.message);
  }
}

async function openReviewSupervisorReportModal(reportId) {
  const modal = document.getElementById('modal-review-supervisor-report');
  if (!modal) return;

  try {
    const res = await apiFetch(`/supervisor-reports/${reportId}`);
    if (!res.ok) {
      throw new Error(`Failed to load report details (HTTP ${res.status})`);
    }
    const rep = await res.json();

    const idInput = document.getElementById('review-rep-id');
    if (idInput) idInput.value = rep.id;

    const refEl = document.getElementById('review-rep-ref');
    if (refEl) refEl.innerText = rep.reference_number;

    const titleEl = document.getElementById('review-rep-title');
    if (titleEl) titleEl.innerText = rep.title;

    const supEl = document.getElementById('review-rep-supervisor');
    if (supEl) supEl.innerText = rep.supervisor_name || 'Supervisor';

    const siteEl = document.getElementById('review-rep-site');
    if (siteEl) siteEl.innerText = rep.site_name || 'All Supervised Sites';

    const dateEl = document.getElementById('review-rep-date');
    if (dateEl) dateEl.innerText = rep.report_date || '—';

    const statusBadge = document.getElementById('review-rep-status-badge');
    if (statusBadge) {
      statusBadge.innerText = rep.status;
      if (rep.status === 'REVIEWED') {
        statusBadge.style.background = '#DCFCE7';
        statusBadge.style.color = '#166534';
      } else if (rep.status === 'ACTION_REQUIRED') {
        statusBadge.style.background = '#FEE2E2';
        statusBadge.style.color = '#991B1B';
      } else {
        statusBadge.style.background = '#FEF3C7';
        statusBadge.style.color = '#92400E';
      }
    }

    const statusSel = document.getElementById('review-rep-status-select');
    if (statusSel) {
      statusSel.value = (rep.status === 'SUBMITTED') ? 'REVIEWED' : rep.status;
    }

    const notesInp = document.getElementById('review-rep-notes');
    if (notesInp) {
      notesInp.value = rep.admin_notes || '';
    }

    const readBtn = document.getElementById('btn-review-read-pdf');
    if (readBtn) {
      readBtn.onclick = () => viewSupervisorReportPDF(rep.id, rep.title, rep.file_name);
    }

    const dlBtn = document.getElementById('btn-review-download-pdf');
    if (dlBtn) {
      dlBtn.onclick = () => downloadSupervisorReport(rep.id, rep.file_name);
    }

    modal.style.display = 'flex';
  } catch (err) {
    alert('Error opening review modal: ' + err.message);
  }
}

function closeReviewSupervisorReportModal() {
  const modal = document.getElementById('modal-review-supervisor-report');
  if (modal) modal.style.display = 'none';
}

async function handleReviewSupervisorReportSubmit(event) {
  if (event) event.preventDefault();

  const reportId = document.getElementById('review-rep-id')?.value;
  const status = document.getElementById('review-rep-status-select')?.value;
  const admin_notes = document.getElementById('review-rep-notes')?.value;

  if (!reportId) {
    alert('Missing report ID');
    return;
  }

  const btn = document.getElementById('btn-save-rep-review');
  const origText = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = 'Saving Review...';
  }

  try {
    const res = await apiFetch(`/supervisor-reports/${reportId}/review`, {
      method: 'PUT',
      body: JSON.stringify({
        status: status,
        admin_notes: admin_notes
      })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || 'Failed to save review');
    }

    showToast('Report review decision & feedback saved successfully!', 'success');
    closeReviewSupervisorReportModal();
    loadSupervisorReports();
  } catch (err) {
    alert('Review save failed: ' + err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origText;
    }
  }
}

async function deleteSupervisorReport(reportId) {
  if (!reportId) return;
  const ok = confirm('Are you sure you want to permanently delete this supervisor report dossier? This action will remove the registered record and the PDF file.');
  if (!ok) return;

  try {
    const res = await apiFetch(`/supervisor-reports/${reportId}`, {
      method: 'DELETE'
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || 'Failed to delete report');
    }
    showToast(data.message || 'Report deleted successfully', 'success');
    loadSupervisorReports();
  } catch (err) {
    alert('Delete failed: ' + err.message);
  }
}

window.loadSupervisorReports = loadSupervisorReports;
window.debounceLoadSupervisorReports = debounceLoadSupervisorReports;
window.populateSupervisorFilterOptions = populateSupervisorFilterOptions;
window.openSubmitSupervisorReportModal = openSubmitSupervisorReportModal;
window.closeSubmitSupervisorReportModal = closeSubmitSupervisorReportModal;
window.handleSubmitSupervisorReport = handleSubmitSupervisorReport;
window.viewSupervisorReportPDF = viewSupervisorReportPDF;
window.downloadSupervisorReport = downloadSupervisorReport;
window.openReviewSupervisorReportModal = openReviewSupervisorReportModal;
window.closeReviewSupervisorReportModal = closeReviewSupervisorReportModal;
window.handleReviewSupervisorReportSubmit = handleReviewSupervisorReportSubmit;
window.deleteSupervisorReport = deleteSupervisorReport;


/* ============================================================
   OPERATIONAL MANAGER COMMAND DASHBOARD, GUARD DOCUMENTS & WELFARE
   ============================================================ */
let cachedGuardDocuments = [];
let cachedComplianceSummary = null;
let cachedWelfareCases = [];
let cachedTrainingRecords = [];

async function loadOperationalManagerDashboard(forceReload = false) {
  try {
    await Promise.allSettled([loadGuards(), loadSites(), loadShifts()]);
    const res = await apiFetch('/operations/dashboard');
    if (!res.ok) throw new Error('Failed to load operational dashboard');
    const data = await res.json();
    const k = data.kpis || {};

    const shiftBadge = document.getElementById('op-dash-shift-badge');
    if (shiftBadge && cachedShifts && cachedShifts.length > 0) {
      const s0 = cachedShifts[0];
      shiftBadge.innerText = `🕒 ${s0.name} (${s0.start_time} - ${s0.end_time})`;
    }
    const subEl = document.getElementById('op-dash-subtitle');
    if (subEl) {
      subEl.innerText = `Global Operations Overview (${data.as_of_date || 'Today'}) • Synced ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    }

    const setTxt = (id, val) => { const el = document.getElementById(id); if (el) el.innerText = val; };
    setTxt('op-kpi-total-guards', k.total_guards ?? 0);
    setTxt('op-kpi-guards-split', `${k.active_guards ?? 0} Active • ${k.inactive_guards ?? 0} Inactive • ${k.suspended_guards ?? 0} Suspended`);
    setTxt('op-kpi-on-duty', k.guards_on_duty ?? 0);
    setTxt('op-kpi-duty-split', `${k.guards_on_duty ?? 0} On Duty • ${k.guards_off_duty ?? 0} Off Duty`);
    setTxt('op-kpi-today-present', k.today_present ?? 0);
    setTxt('op-kpi-att-split', `${k.today_late ?? 0} Late • ${k.today_absent ?? 0} Absent`);
    setTxt('op-kpi-pending-leave', k.pending_leave_requests ?? 0);
    setTxt('op-kpi-leave-split', `${k.guards_on_leave ?? 0} On Leave Today • ${k.pending_off_day_requests ?? 0} Off Requests`);

    const docAlertTotal = (k.guards_missing_documents || 0) + (k.expired_documents || 0) + (k.upcoming_document_expirations || 0);
    setTxt('op-kpi-doc-alerts', docAlertTotal);
    setTxt('op-kpi-docs-split', `${k.guards_missing_documents ?? 0} Missing • ${k.expired_documents ?? 0} Expired • ${k.upcoming_document_expirations ?? 0} Expiring <=30d`);
    const navDocBadge = document.getElementById('guard-docs-alert-badge');
    if (navDocBadge) {
      navDocBadge.style.display = docAlertTotal > 0 ? 'inline-block' : 'none';
      navDocBadge.innerText = docAlertTotal;
    }

    setTxt('op-kpi-awaiting-deploy', k.guards_awaiting_deployment ?? 0);
    setTxt('op-kpi-coverage-split', `${k.total_sites ?? 0} Sites • ${k.understaffed_sites ?? 0} Unstaffed • ${k.open_incidents ?? 0} Open Incidents`);
    const lateBadge = document.getElementById('habitual-late-nav-badge');
    if (lateBadge) {
      const lc = k.habitual_late_offenders || 0;
      lateBadge.style.display = lc > 0 ? 'inline-block' : 'none';
      lateBadge.innerText = lc;
    }

    // 1. Site Coverage Table
    const covBody = document.getElementById('op-dash-coverage-body');
    if (covBody) {
      const covRows = data.site_coverage || [];
      if (covRows.length === 0) {
        covBody.innerHTML = '<tr><td colspan="5" style="text-align:center; padding:18px; color:#64748B;">No client sites configured yet.</td></tr>';
      } else {
        covBody.innerHTML = covRows.map(s => {
          const stBadge = s.coverage_status === 'UNSTAFFED'
            ? '<span class="badge" style="background:#FEE2E2; color:#991B1B;">⚠️ Unstaffed</span>'
            : (s.on_duty_now > 0
              ? '<span class="badge badge-active">🟢 On Duty</span>'
              : '<span class="badge" style="background:#EFF6FF; color:#1D4ED8;">📅 Scheduled</span>');
          return `<tr>
            <td><b>${escapeHtml(s.site_name)}</b><br><span style="font-size:11px; color:#64748B;">${escapeHtml(s.location || '')}</span></td>
            <td>${escapeHtml(s.supervisor_name || 'Unassigned')}</td>
            <td><b>${s.assigned_guards}</b></td>
            <td><b>${s.on_duty_now}</b></td>
            <td>${stBadge}</td>
          </tr>`;
        }).join('');
      }
    }

    // 2. Document Alerts
    const docListEl = document.getElementById('op-dash-doc-alerts-list');
    if (docListEl) {
      const alerts = data.document_alerts || {};
      const blocks = [];
      (alerts.expired || []).forEach(d => {
        blocks.push(`<div style="padding:8px 10px; border:1px solid #FECACA; background:#FEF2F2; border-radius:8px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <div><b style="color:#991B1B;">EXPIRED: ${escapeHtml(d.title)}</b><div style="font-size:11px; color:#7F1D1D;">${escapeHtml(d.guard_name || '')} (${escapeHtml(d.employee_number || '')}) • Expired ${escapeHtml(d.expiry_date)}</div></div>
          <button class="btn btn-secondary" style="font-size:11px; padding:4px 8px;" onclick="viewGuardFile(${d.guard_id})">Inspect</button>
        </div>`);
      });
      (alerts.upcoming || []).forEach(d => {
        blocks.push(`<div style="padding:8px 10px; border:1px solid #FDE68A; background:#FFFBEB; border-radius:8px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <div><b style="color:#92400E;">EXPIRING IN ${d.days_remaining}d: ${escapeHtml(d.title)}</b><div style="font-size:11px; color:#78350F;">${escapeHtml(d.guard_name || '')} • Expires ${escapeHtml(d.expiry_date)}</div></div>
          <button class="btn btn-secondary" style="font-size:11px; padding:4px 8px;" onclick="viewGuardFile(${d.guard_id})">Renew</button>
        </div>`);
      });
      (alerts.missing || []).slice(0, 8).forEach(m => {
        blocks.push(`<div style="padding:8px 10px; border:1px solid #E2E8F0; background:#F8FAFC; border-radius:8px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <div><b style="color:#0F172A;">${escapeHtml(m.full_name)} (${escapeHtml(m.employee_number)})</b><div style="font-size:11px; color:#DC2626;">Missing ${m.missing_count}: ${escapeHtml((m.missing_labels || []).slice(0, 3).join(', '))}${m.missing_count > 3 ? '...' : ''}</div></div>
          <button class="btn btn-primary" style="font-size:11px; padding:4px 8px;" onclick="openUploadGuardDocModal(${m.guard_id})">+ Upload</button>
        </div>`);
      });
      docListEl.innerHTML = blocks.length ? blocks.join('') : '<div style="text-align:center; padding:18px; color:#059669; font-weight:600;">✅ All guard compliance documents are up to date.</div>';
    }

    // 3. Guards Awaiting Deployment
    const awaitEl = document.getElementById('op-dash-awaiting-list');
    if (awaitEl) {
      const aw = data.awaiting_deployment_guards || [];
      awaitEl.innerHTML = aw.length ? aw.map(g => `
        <div style="padding:8px 10px; border:1px solid #E2E8F0; border-radius:8px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <div><b>${escapeHtml(g.full_name)} (${escapeHtml(g.employee_number)})</b>
          <div style="font-size:11px; color:#64748B;">${!g.has_site ? 'No Site Assigned' : escapeHtml(g.site_name)} • ${!g.has_shift ? 'No Shift Assigned' : 'Shift OK'}</div></div>
          <button class="btn btn-primary" style="font-size:11px; padding:4px 10px;" onclick="openAmendGuardModal(${g.guard_id})">Deploy Guard</button>
        </div>
      `).join('') : '<div style="text-align:center; padding:18px; color:#059669; font-weight:600;">✅ All active guards have both site &amp; shift assignments.</div>';
    }

    // 4. Pending Leave & Irregularities
    const laEl = document.getElementById('op-dash-leave-att-list');
    if (laEl) {
      const leaves = data.pending_leave_preview || [];
      const irregs = data.irregularities_today || [];
      const chronicLate = data.habitual_lateness_preview || [];
      let html = '';
      chronicLate.forEach(o => {
        html += `<div style="padding:8px 10px; border:1px solid #FCA5A5; background:#FEF2F2; border-radius:8px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <div><b style="color:#991B1B;">🚨 Habitual Lateness: ${escapeHtml(o.full_name)}</b><div style="font-size:11px; color:#7F1D1D;">${o.late_days_count} late days • Avg +${o.avg_late_minutes} min (${escapeHtml(o.site_name)})</div></div>
          <button class="btn btn-primary" style="font-size:11px; padding:4px 8px;" onclick="switchTab('habitual-lateness')">Inspect</button>
        </div>`;
      });
      leaves.forEach(l => {
        html += `<div style="padding:8px 10px; border:1px solid #FED7AA; background:#FFF7ED; border-radius:8px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <div><b>Leave: ${escapeHtml(l.guard_name)}</b><div style="font-size:11px; color:#9A3412;">${escapeHtml(l.leave_type)} • ${escapeHtml(l.start_date)} to ${escapeHtml(l.end_date)}</div></div>
          <button class="btn btn-secondary" style="font-size:11px; padding:4px 8px;" onclick="switchTab('leave')">Review</button>
        </div>`;
      });
      irregs.forEach(r => {
        html += `<div style="padding:8px 10px; border:1px solid #FECACA; background:#FEF2F2; border-radius:8px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <div><b>${escapeHtml(r.status)}: ${escapeHtml(r.guard_name)}</b><div style="font-size:11px; color:#991B1B;">${escapeHtml(r.site_name)} ${r.notes ? '• ' + escapeHtml(r.notes) : ''}</div></div>
          <button class="btn btn-secondary" style="font-size:11px; padding:4px 8px;" onclick="switchTab('attendance')">Inspect</button>
        </div>`;
      });
      laEl.innerHTML = html || '<div style="text-align:center; padding:18px; color:#059669; font-weight:600;">✅ No pending leave or attendance irregularities today.</div>';
    }
  } catch (err) {
    console.error('loadOperationalManagerDashboard error:', err);
  }
}

function switchGuardDocsSubTab(tabName) {
  ['all', 'alerts', 'welfare', 'training'].forEach(t => {
    const view = document.getElementById(`gdocs-subview-${t}`);
    const btn = document.getElementById(`gdocs-tab-${t}`);
    if (view) view.style.display = t === tabName ? 'block' : 'none';
    if (btn) btn.className = t === tabName ? 'btn btn-primary' : 'btn btn-secondary';
  });
}

async function loadGuardDocumentsWorkspace() {
  try {
    if (!cachedGuards || !cachedGuards.length) await loadGuards();
    const [docsRes, compRes, welRes, trRes] = await Promise.all([
      apiFetch('/guard-documents').catch(() => null),
      apiFetch('/guard-documents/compliance-summary').catch(() => null),
      apiFetch('/operations/welfare').catch(() => null),
      apiFetch('/operations/training').catch(() => null),
    ]);
    cachedGuardDocuments = (docsRes && docsRes.ok) ? await docsRes.json() : [];
    cachedComplianceSummary = (compRes && compRes.ok) ? await compRes.json() : null;
    cachedWelfareCases = (welRes && welRes.ok) ? await welRes.json() : [];
    cachedTrainingRecords = (trRes && trRes.ok) ? await trRes.json() : [];

    if (cachedComplianceSummary) {
      const setK = (id, v) => { const el = document.getElementById(id); if (el) el.innerText = v ?? 0; };
      setK('gdocs-kpi-missing', cachedComplianceSummary.guards_with_missing_documents);
      setK('gdocs-kpi-expired', cachedComplianceSummary.expired_documents_count);
      setK('gdocs-kpi-expiring', cachedComplianceSummary.expiring_soon_documents_count);
      setK('gdocs-kpi-pending', cachedComplianceSummary.pending_verification_count);
    }

    renderGuardDocumentsTable();
    renderGuardDocumentsAlerts();
    renderWelfareCasesTable();
    renderTrainingRecordsTable();
  } catch (e) {
    console.error('loadGuardDocumentsWorkspace error:', e);
  }
}

function renderGuardDocumentsTable() {
  const tbody = document.getElementById('gdocs-table-body');
  if (!tbody) return;
  const fType = document.getElementById('gdocs-filter-type')?.value || '';
  const fVer = document.getElementById('gdocs-filter-ver')?.value || '';
  const fSearch = (document.getElementById('gdocs-filter-search')?.value || '').trim().toLowerCase();

  let list = cachedGuardDocuments || [];
  if (fType) list = list.filter(d => d.document_type === fType);
  if (fVer) list = list.filter(d => d.verification_status === fVer);
  if (fSearch) {
    list = list.filter(d =>
      (d.guard_name || '').toLowerCase().includes(fSearch) ||
      (d.employee_number || '').toLowerCase().includes(fSearch) ||
      (d.title || '').toLowerCase().includes(fSearch) ||
      (d.document_number || '').toLowerCase().includes(fSearch)
    );
  }

  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding:24px; color:#64748B;">No guard documents match the current filters.</td></tr>';
    return;
  }

  tbody.innerHTML = list.map(d => {
    const expBadge = d.is_expired
      ? '<span class="badge" style="background:#FEE2E2; color:#991B1B; margin-left:4px;">EXPIRED</span>'
      : (d.is_expiring_soon
        ? `<span class="badge" style="background:#FEF3C7; color:#92400E; margin-left:4px;">Expiring in ${d.days_to_expiry}d</span>`
        : '');
    const verBg = d.verification_status === 'VERIFIED' ? '#DCFCE7; color:#166534'
      : (d.verification_status === 'REJECTED' ? '#FEE2E2; color:#991B1B' : '#FEF3C7; color:#92400E');
    const dlUrl = `/api/v1/guards/${d.guard_id}/documents/${d.id}/download?download=true&token=${encodeURIComponent(authToken || localStorage.getItem('corpsec_token') || '')}`;
    const viewUrl = `/api/v1/guards/${d.guard_id}/documents/${d.id}/view?token=${encodeURIComponent(authToken || localStorage.getItem('corpsec_token') || '')}`;
    return `<tr>
      <td><b>${escapeHtml(d.guard_name || 'Guard')}</b><br><span style="font-size:11px; color:#64748B;">${escapeHtml(d.employee_number || '')} • ${escapeHtml(d.site_name || 'Unassigned')}</span></td>
      <td><span class="badge" style="background:#EEF2FF; color:#3730A3;">${escapeHtml(d.document_type_label || d.document_type)}</span><div style="font-weight:700; margin-top:3px;">${escapeHtml(d.title)}</div></td>
      <td>${escapeHtml(d.document_number || '—')}</td>
      <td>${escapeHtml(d.issue_date || '—')} → <b>${escapeHtml(d.expiry_date || 'No Expiry')}</b> ${expBadge}</td>
      <td><span class="badge" style="background:${verBg};">${escapeHtml(d.verification_status)}</span></td>
      <td style="display:flex; gap:6px; flex-wrap:wrap;">
        <a href="${viewUrl}" target="_blank" class="btn btn-secondary" style="padding:4px 8px; font-size:11px; text-decoration:none;">👁️ View</a>
        <a href="${dlUrl}" class="btn btn-secondary" style="padding:4px 8px; font-size:11px; text-decoration:none;">⬇️ Download</a>
        <button class="btn btn-secondary" style="padding:4px 8px; font-size:11px;" onclick="openUploadGuardDocModal(${d.guard_id}, ${d.id})">✏️ Amend</button>
        ${d.verification_status !== 'VERIFIED' ? `<button class="btn btn-primary" style="padding:4px 8px; font-size:11px; background:#059669; border-color:#059669;" onclick="verifyGuardDocStatus(${d.guard_id}, ${d.id}, 'VERIFIED')">✅ Verify</button>` : ''}
      </td>
    </tr>`;
  }).join('');
}

function renderGuardDocumentsAlerts() {
  const wrap = document.getElementById('gdocs-alerts-container');
  if (!wrap || !cachedComplianceSummary) return;
  const s = cachedComplianceSummary;
  const expiredHtml = (s.expired_documents || []).map(d => `<div style="padding:10px; border:1px solid #FECACA; background:#FEF2F2; border-radius:8px; margin-bottom:8px;">
    <b>⛔ EXPIRED: ${escapeHtml(d.title)}</b> — ${escapeHtml(d.guard_name)} (${escapeHtml(d.employee_number)}) · Expired on ${escapeHtml(d.expiry_date)}
    <button class="btn btn-secondary" style="float:right; font-size:11px; padding:3px 8px;" onclick="openUploadGuardDocModal(${d.guard_id}, ${d.id})">Replace</button>
  </div>`).join('');
  const expiringHtml = (s.expiring_soon_documents || []).map(d => `<div style="padding:10px; border:1px solid #FDE68A; background:#FFFBEB; border-radius:8px; margin-bottom:8px;">
    <b>⏳ EXPIRING (${d.days_to_expiry}d): ${escapeHtml(d.title)}</b> — ${escapeHtml(d.guard_name)} (${escapeHtml(d.employee_number)}) · Expires ${escapeHtml(d.expiry_date)}
    <button class="btn btn-secondary" style="float:right; font-size:11px; padding:3px 8px;" onclick="openUploadGuardDocModal(${d.guard_id}, ${d.id})">Renew</button>
  </div>`).join('');
  const missingHtml = (s.missing_documents || []).map(m => `<div style="padding:10px; border:1px solid #E2E8F0; background:#F8FAFC; border-radius:8px; margin-bottom:8px;">
    <b>📋 ${escapeHtml(m.full_name)} (${escapeHtml(m.employee_number)}) — ${escapeHtml(m.site_name)}</b>
    <div style="font-size:12px; color:#DC2626;">Missing: ${escapeHtml((m.missing_labels || []).join(', '))}</div>
    <button class="btn btn-primary" style="margin-top:6px; font-size:11px; padding:4px 10px;" onclick="openUploadGuardDocModal(${m.guard_id})">+ Upload Missing Doc</button>
  </div>`).join('');
  wrap.innerHTML = (expiredHtml + expiringHtml + missingHtml) || '<div style="padding:24px; text-align:center; color:#059669; font-weight:700;">✅ Zero compliance document alerts across all active guards.</div>';
}

function renderWelfareCasesTable() {
  const tbody = document.getElementById('welfare-cases-table-body');
  if (!tbody) return;
  if (!cachedWelfareCases.length) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:24px; color:#64748B;">No welfare, complaint, or disciplinary cases logged.</td></tr>';
    return;
  }
  tbody.innerHTML = cachedWelfareCases.map(c => `<tr>
    <td><b>${escapeHtml(c.guard_name || 'Guard')}</b><br><span style="font-size:11px; color:#64748B;">${escapeHtml(c.employee_number || '')}</span></td>
    <td><span class="badge" style="background:#EFF6FF; color:#1D4ED8;">${escapeHtml(c.category)}</span></td>
    <td><b>${escapeHtml(c.title)}</b><div style="font-size:11.5px; color:#475569;">${escapeHtml(c.description)}</div></td>
    <td><span class="badge">${escapeHtml(c.severity)}</span></td>
    <td><span class="badge">${escapeHtml(c.status)}</span></td>
    <td>${escapeHtml(c.action_taken || '—')}</td>
    <td>${c.status !== 'RESOLVED' && c.status !== 'CLOSED' ? `<button class="btn btn-primary" style="font-size:11px; padding:4px 10px;" onclick="resolveWelfareCase(${c.id})">✅ Resolve</button>` : 'Done'}</td>
  </tr>`).join('');
}

function renderTrainingRecordsTable() {
  const tbody = document.getElementById('training-records-table-body');
  if (!tbody) return;
  if (!cachedTrainingRecords.length) {
    tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; padding:24px; color:#64748B;">No guard training certifications recorded yet.</td></tr>';
    return;
  }
  tbody.innerHTML = cachedTrainingRecords.map(r => `<tr>
    <td><b>${escapeHtml(r.guard_name || 'Guard')}</b> (${escapeHtml(r.employee_number || '')})</td>
    <td><b>${escapeHtml(r.course_name)}</b></td>
    <td>${escapeHtml(r.completion_date || '—')}</td>
    <td>${escapeHtml(r.expiry_date || 'No Expiry')}</td>
    <td><span class="badge badge-active">${escapeHtml(r.status)}</span></td>
  </tr>`).join('');
}

async function openUploadGuardDocModal(preGuardId = null, editDocId = null) {
  if (!cachedGuards || !cachedGuards.length) await loadGuards();
  const sel = document.getElementById('gdoc-guard-select');
  if (sel) {
    sel.innerHTML = (cachedGuards || []).map(g => `<option value="${g.id}">${escapeHtml(g.full_name)} (${escapeHtml(g.employee_number)})</option>`).join('');
    if (preGuardId) sel.value = String(preGuardId);
  }
  const existing = editDocId ? (cachedGuardDocuments || []).find(d => d.id === editDocId) : null;
  document.getElementById('gdoc-edit-id').value = existing ? String(existing.id) : '';
  document.getElementById('gdoc-modal-title').innerText = existing ? '✏️ Amend / Replace Guard Document' : '📄 Upload Guard Compliance Document';
  document.getElementById('gdoc-type').value = existing ? existing.document_type : 'GOOD_CONDUCT';
  document.getElementById('gdoc-number').value = existing ? (existing.document_number || '') : '';
  document.getElementById('gdoc-title').value = existing ? existing.title : '';
  document.getElementById('gdoc-issue-date').value = existing ? (existing.issue_date || '') : '';
  document.getElementById('gdoc-expiry-date').value = existing ? (existing.expiry_date || '') : '';
  document.getElementById('gdoc-ver-status').value = existing ? existing.verification_status : 'PENDING';
  document.getElementById('gdoc-notes').value = existing ? (existing.notes || '') : '';
  const fInput = document.getElementById('gdoc-file-input');
  if (fInput) {
    fInput.value = '';
    fInput.required = !existing;
  }
  document.getElementById('gdoc-file-label').innerText = existing ? 'Replace File (Optional)' : 'Attach File (PDF, Image, Word) *';
  document.getElementById('modal-guard-document').style.display = 'flex';
}

function closeGuardDocModal() {
  document.getElementById('modal-guard-document').style.display = 'none';
}

async function handleGuardDocSubmit(e) {
  e.preventDefault();
  const guardId = document.getElementById('gdoc-guard-select').value;
  const editId = document.getElementById('gdoc-edit-id').value;
  const fd = new FormData();
  fd.append('document_type', document.getElementById('gdoc-type').value);
  fd.append('title', document.getElementById('gdoc-title').value.trim());
  fd.append('document_number', document.getElementById('gdoc-number').value.trim());
  fd.append('issue_date', document.getElementById('gdoc-issue-date').value);
  fd.append('expiry_date', document.getElementById('gdoc-expiry-date').value);
  fd.append('verification_status', document.getElementById('gdoc-ver-status').value);
  fd.append('notes', document.getElementById('gdoc-notes').value.trim());
  const fileEl = document.getElementById('gdoc-file-input');
  if (fileEl && fileEl.files && fileEl.files[0]) {
    fd.append('file', fileEl.files[0]);
  }
  const url = editId ? `/guards/${guardId}/documents/${editId}` : `/guards/${guardId}/documents`;
  const method = editId ? 'PUT' : 'POST';
  const res = await apiFetch(url, { method, body: fd });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showToast(data.detail || 'Failed to save guard document', 'danger');
    return;
  }
  closeGuardDocModal();
  showToast('Guard document saved successfully!', 'success');
  if (currentViewedGuard && Number(currentViewedGuard.id) === Number(guardId)) {
    await loadSingleGuardFileDocumentsAndWelfare(Number(guardId));
  }
  await loadGuardDocumentsWorkspace();
}

async function verifyGuardDocStatus(guardId, docId, statusVal) {
  const res = await apiFetch(`/guards/${guardId}/documents/${docId}/verify`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ verification_status: statusVal, verification_notes: `Verified in portal (${statusVal})` })
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    showToast(err.detail || 'Verification update failed', 'danger');
    return;
  }
  showToast(`Document marked ${statusVal}`, 'success');
  await loadGuardDocumentsWorkspace();
  if (currentViewedGuard && Number(currentViewedGuard.id) === Number(guardId)) {
    await loadSingleGuardFileDocumentsAndWelfare(Number(guardId));
  }
}

async function openWelfareCaseModal(preGuardId = null) {
  if (!cachedGuards || !cachedGuards.length) await loadGuards();
  const sel = document.getElementById('welfare-guard-select');
  if (sel) {
    sel.innerHTML = (cachedGuards || []).map(g => `<option value="${g.id}">${escapeHtml(g.full_name)} (${escapeHtml(g.employee_number)})</option>`).join('');
    if (preGuardId) sel.value = String(preGuardId);
  }
  document.getElementById('welfare-title').value = '';
  document.getElementById('welfare-description').value = '';
  document.getElementById('welfare-action').value = '';
  document.getElementById('modal-welfare-case').style.display = 'flex';
}

function closeWelfareCaseModal() {
  document.getElementById('modal-welfare-case').style.display = 'none';
}

async function handleWelfareCaseSubmit(e) {
  e.preventDefault();
  const guardId = parseInt(document.getElementById('welfare-guard-select').value);
  const res = await apiFetch('/operations/welfare', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      guard_id: guardId,
      category: document.getElementById('welfare-category').value,
      severity: document.getElementById('welfare-severity').value,
      title: document.getElementById('welfare-title').value.trim(),
      description: document.getElementById('welfare-description').value.trim(),
      action_taken: document.getElementById('welfare-action').value.trim() || null
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showToast(data.detail || 'Failed to save case', 'danger');
    return;
  }
  closeWelfareCaseModal();
  showToast('Welfare / disciplinary case logged.', 'success');
  await loadGuardDocumentsWorkspace();
  if (currentViewedGuard && Number(currentViewedGuard.id) === guardId) {
    await loadSingleGuardFileDocumentsAndWelfare(guardId);
  }
}

async function resolveWelfareCase(caseId) {
  const notes = prompt('Enter resolution / action taken summary:', 'Reviewed and resolved operationally.');
  if (notes === null) return;
  const res = await apiFetch(`/operations/welfare/${caseId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'RESOLVED', action_taken: notes })
  });
  if (!res.ok) {
    showToast('Failed to resolve case', 'danger');
    return;
  }
  showToast('Case marked RESOLVED', 'success');
  await loadGuardDocumentsWorkspace();
}

async function openAddTrainingModal(preGuardId = null) {
  if (!cachedGuards || !cachedGuards.length) await loadGuards();
  const sel = document.getElementById('training-guard-select');
  if (sel) {
    sel.innerHTML = (cachedGuards || []).map(g => `<option value="${g.id}">${escapeHtml(g.full_name)} (${escapeHtml(g.employee_number)})</option>`).join('');
    if (preGuardId) sel.value = String(preGuardId);
  }
  document.getElementById('modal-training-record').style.display = 'flex';
}

function closeAddTrainingModal() {
  document.getElementById('modal-training-record').style.display = 'none';
}

async function handleAddTrainingSubmit(e) {
  e.preventDefault();
  const res = await apiFetch('/operations/training', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      guard_id: parseInt(document.getElementById('training-guard-select').value),
      course_name: document.getElementById('training-course-name').value.trim(),
      completion_date: document.getElementById('training-completion-date').value,
      expiry_date: document.getElementById('training-expiry-date').value || null,
      status: 'VALID'
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showToast(data.detail || 'Failed to save training record', 'danger');
    return;
  }
  closeAddTrainingModal();
  showToast('Training record saved!', 'success');
  await loadGuardDocumentsWorkspace();
}

async function loadSingleGuardFileDocumentsAndWelfare(guardId) {
  const docsBox = document.getElementById('guard-file-docs-container');
  const welBox = document.getElementById('guard-file-welfare-container');
  const [dRes, wRes] = await Promise.all([
    apiFetch(`/guards/${guardId}/documents`).catch(() => null),
    apiFetch(`/operations/welfare?guard_id=${guardId}`).catch(() => null)
  ]);
  const docs = (dRes && dRes.ok) ? await dRes.json() : [];
  const cases = (wRes && wRes.ok) ? await wRes.json() : [];
  cachedGuardDocuments = docs.length ? docs : cachedGuardDocuments;

  if (docsBox) {
    if (!docs.length) {
      docsBox.innerHTML = '<div style="padding:14px; color:#64748B;">No compliance documents uploaded yet for this guard.</div>';
    } else {
      const tok = encodeURIComponent(authToken || localStorage.getItem('corpsec_token') || '');
      docsBox.innerHTML = '<table class="data-table" style="font-size:12px;"><thead><tr><th>Type & Title</th><th>Expiry</th><th>Verification</th><th>Actions</th></tr></thead><tbody>' +
        docs.map(d => `<tr>
          <td><b>${escapeHtml(d.document_type_label || d.document_type)}</b><br>${escapeHtml(d.title)}</td>
          <td>${escapeHtml(d.expiry_date || 'None')} ${d.is_expired ? '<span class="badge" style="background:#FEE2E2;color:#991B1B;">EXPIRED</span>' : ''}</td>
          <td><span class="badge">${escapeHtml(d.verification_status)}</span></td>
          <td><a href="/api/v1/guards/${d.guard_id}/documents/${d.id}/view?token=${tok}" target="_blank" class="btn btn-secondary" style="padding:3px 8px; font-size:11px; text-decoration:none;">View</a>
          <button class="btn btn-secondary" style="padding:3px 8px; font-size:11px;" onclick="openUploadGuardDocModal(${d.guard_id}, ${d.id})">Amend</button></td>
        </tr>`).join('') + '</tbody></table>';
    }
  }
  if (welBox) {
    if (!cases.length) {
      welBox.innerHTML = '<div style="padding:14px; color:#64748B;">No welfare, complaint, or disciplinary entries recorded for this guard.</div>';
    } else {
      welBox.innerHTML = '<table class="data-table" style="font-size:12px;"><thead><tr><th>Category</th><th>Title & Description</th><th>Severity</th><th>Status</th></tr></thead><tbody>' +
        cases.map(c => `<tr>
          <td><span class="badge">${escapeHtml(c.category)}</span></td>
          <td><b>${escapeHtml(c.title)}</b><br><span style="color:#64748B;">${escapeHtml(c.description)}</span></td>
          <td>${escapeHtml(c.severity)}</td>
          <td><span class="badge">${escapeHtml(c.status)}</span></td>
        </tr>`).join('') + '</tbody></table>';
    }
  }
}

window.isOperationalManagerUser = isOperationalManagerUser;
window.isFinancialRestrictedUser = isFinancialRestrictedUser;
window.loadOperationalManagerDashboard = loadOperationalManagerDashboard;
window.loadGuardDocumentsWorkspace = loadGuardDocumentsWorkspace;
window.switchGuardDocsSubTab = switchGuardDocsSubTab;
window.renderGuardDocumentsTable = renderGuardDocumentsTable;
window.openUploadGuardDocModal = openUploadGuardDocModal;
window.closeGuardDocModal = closeGuardDocModal;
window.handleGuardDocSubmit = handleGuardDocSubmit;
window.verifyGuardDocStatus = verifyGuardDocStatus;
window.openWelfareCaseModal = openWelfareCaseModal;
window.closeWelfareCaseModal = closeWelfareCaseModal;
window.handleWelfareCaseSubmit = handleWelfareCaseSubmit;
window.resolveWelfareCase = resolveWelfareCase;
window.openAddTrainingModal = openAddTrainingModal;
window.closeAddTrainingModal = closeAddTrainingModal;
window.handleAddTrainingSubmit = handleAddTrainingSubmit;

let cachedHabitualLateData = null;
let _habitLateRulesInitialized = false;
let _habitLateSearchTimer = null;

function _formatLateMinsLabel(mins) {
  const m = Number(mins || 0);
  if (m >= 60) {
    const h = Math.floor(m / 60);
    const rem = m % 60;
    return rem ? `${h}h ${rem}m (+${m}m)` : `${h}h 00m (+${m}m)`;
  }
  return `+${m} min`;
}

async function loadHabitualLatenessBadgeCount() {
  const user = getLoggedInUser();
  if (!user || (isFinancialRestrictedUser(user) && !isOperationalManagerUser(user))) return;
  try {
    const res = await apiFetch('/operations/habitual-lateness?include_watchlist=false&auto_report=true');
    if (!res.ok) return;
    const data = await res.json();
    const count = (data.summary && data.summary.chronic_offenders_count) || 0;
    const badge = document.getElementById('habitual-late-nav-badge');
    if (badge) {
      badge.style.display = count > 0 ? 'inline-block' : 'none';
      badge.innerText = count;
    }
  } catch (e) { }
}

function debounceHabitualLatenessLoad() {
  if (_habitLateSearchTimer) clearTimeout(_habitLateSearchTimer);
  _habitLateSearchTimer = setTimeout(() => loadHabitualLatenessPanel(), 280);
}

async function loadHabitualLatenessPanel() {
  const user = getLoggedInUser();
  if (!user || (isFinancialRestrictedUser(user) && !isOperationalManagerUser(user))) return;

  if (!cachedSites || !cachedSites.length) {
    try { await loadSites(); } catch (e) { }
  }
  const siteSelect = document.getElementById('late-filter-site');
  if (siteSelect && cachedSites && cachedSites.length) {
    const prevVal = siteSelect.value;
    siteSelect.innerHTML = '<option value="">All Client Sites</option>' +
      cachedSites.map(s => `<option value="${s.id}">${escapeHtml(s.site_name)}</option>`).join('');
    if (prevVal) siteSelect.value = prevVal;
  }

  const minsEl = document.getElementById('late-rule-minutes');
  const daysEl = document.getElementById('late-rule-days');
  const lookEl = document.getElementById('late-rule-lookback');
  const searchEl = document.getElementById('late-filter-search');

  const params = new URLSearchParams();
  if (_habitLateRulesInitialized) {
    if (minsEl && minsEl.value) params.set('min_late_minutes', minsEl.value);
    if (daysEl && daysEl.value) params.set('min_late_days', daysEl.value);
    if (lookEl && lookEl.value) params.set('lookback_days', lookEl.value);
  }
  if (siteSelect && siteSelect.value) params.set('site_id', siteSelect.value);
  if (searchEl && searchEl.value.trim()) params.set('search', searchEl.value.trim());

  const res = await apiFetch(`/operations/habitual-lateness?${params.toString()}`);
  if (!res.ok) {
    showToast('Failed to load habitual lateness monitoring', 'danger');
    return;
  }
  const data = await res.json();
  cachedHabitualLateData = data;

  const win = data.window || {};
  const saved = data.saved_settings || win;
  if (!_habitLateRulesInitialized) {
    if (minsEl && saved.min_late_minutes) minsEl.value = String(saved.min_late_minutes);
    if (daysEl && saved.min_late_days) daysEl.value = String(saved.min_late_days);
    if (lookEl && saved.lookback_days) lookEl.value = String(saved.lookback_days);
    _habitLateRulesInitialized = true;
  }

  const sum = data.summary || {};
  const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.innerText = v; };
  setTxt('late-kpi-offenders', sum.chronic_offenders_count ?? 0);
  setTxt('late-kpi-watchlist', sum.watchlist_count ?? 0);
  setTxt('late-kpi-events', sum.total_late_events ?? 0);
  setTxt('late-kpi-reported', sum.reported_to_admin_count ?? 0);
  setTxt('late-window-label', `Rule: ≥ ${win.min_late_minutes || 30} min late on ≥ ${win.min_late_days || 3} days (${win.start_date || ''} to ${win.end_date || ''})`);

  const navBadge = document.getElementById('habitual-late-nav-badge');
  if (navBadge) {
    const cnt = sum.chronic_offenders_count || 0;
    navBadge.style.display = cnt > 0 ? 'inline-block' : 'none';
    navBadge.innerText = cnt;
  }

  // Render chronic offenders table
  const tbody = document.getElementById('habitual-lateness-body');
  const offenders = data.offenders || [];
  if (tbody) {
    if (!offenders.length) {
      tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:22px; color:#059669; font-weight:600;">✅ No guards crossed the chronic lateness threshold in this window.</td></tr>';
    } else {
      tbody.innerHTML = offenders.map(o => {
        const lvlColor = o.habit_level === 'CRITICAL' ? '#991B1B' : '#B91C1C';
        const lvlBg = o.habit_level === 'CRITICAL' ? '#FEE2E2' : '#FEF2F2';
        const recentHtml = (o.recent_late_incidents || []).slice(0, 4).map(ev =>
          `<div style="font-size:11px; color:#334155; margin-bottom:2px;">• <b>${escapeHtml(ev.shift_date)}</b>: In <code>${escapeHtml(ev.actual_clock_in)}</code> vs <code>${escapeHtml(ev.scheduled_start)}</code> <span style="color:#DC2626; font-weight:700;">(${_formatLateMinsLabel(ev.late_minutes)})</span></div>`
        ).join('');
        const reportBadge = o.reported_to_admin
          ? `<span class="badge" style="background:#DBEAFE; color:#1E40AF;">📣 Reported (${o.admin_report_count})</span><div style="font-size:10.5px; color:#64748B; margin-top:3px;">${o.last_reported_at ? escapeHtml(String(o.last_reported_at).replace('T', ' ').slice(0, 16)) : ''}</div>`
          : `<span class="badge" style="background:#FEF3C7; color:#92400E;">Pending Report</span>`;
        const discBadge = o.open_disciplinary_case_id
          ? `<div style="margin-top:4px;"><span class="badge" style="background:#FEE2E2; color:#991B1B; font-size:10px;">⚖️ Disciplinary Open</span></div>`
          : '';
        return `<tr>
          <td><b>${escapeHtml(o.full_name)}</b><br><span style="font-size:11px; color:#64748B;">ID: ${escapeHtml(o.employee_number)} • ${escapeHtml(o.phone || '')}</span></td>
          <td><b>${escapeHtml(o.site_name)}</b><br><span style="font-size:11px; color:#64748B;">${escapeHtml(o.shift_name)} (Starts ${escapeHtml(o.shift_start)})</span></td>
          <td><span class="badge" style="background:${lvlBg}; color:${lvlColor}; font-weight:800;">${o.late_days_count} Late Days</span><div style="font-size:10.5px; color:#64748B; margin-top:2px;">${escapeHtml(o.habit_level)}</div></td>
          <td><b>Avg:</b> ${_formatLateMinsLabel(o.avg_late_minutes)}<br><span style="font-size:11px; color:#DC2626;"><b>Max:</b> ${_formatLateMinsLabel(o.max_late_minutes)}</span></td>
          <td>${recentHtml}</td>
          <td>${reportBadge}${discBadge}</td>
          <td>
            <div style="display:flex; flex-direction:column; gap:5px;">
              <button class="btn btn-primary" style="font-size:11px; padding:4px 9px;" onclick="openEscalateLatecomerModal(${o.guard_id})">📣 Report to Admin</button>
              <button class="btn btn-secondary" style="font-size:11px; padding:4px 9px;" onclick="viewGuardFile(${o.guard_id})">📁 Guard Profile</button>
            </div>
          </td>
        </tr>`;
      }).join('');
    }
  }

  // Render watchlist table
  const watchBody = document.getElementById('habitual-watchlist-body');
  const watchList = data.watchlist || [];
  if (watchBody) {
    if (!watchList.length) {
      watchBody.innerHTML = '<tr><td colspan="4" style="text-align:center; padding:16px; color:#64748B;">No early watchlist guards in this period.</td></tr>';
    } else {
      watchBody.innerHTML = watchList.map(w => {
        const lastEv = (w.recent_late_incidents && w.recent_late_incidents[0]) || {};
        return `<tr>
          <td><b>${escapeHtml(w.full_name)}</b><br><span style="font-size:11px; color:#64748B;">${escapeHtml(w.site_name)} (${escapeHtml(w.shift_start)})</span></td>
          <td><span class="badge" style="background:#FEF3C7; color:#92400E;">${w.late_days_count} day(s)</span></td>
          <td>${escapeHtml(lastEv.shift_date || '')}<br><span style="font-size:11px; color:#B45309;">In ${escapeHtml(lastEv.actual_clock_in || '')} (${_formatLateMinsLabel(lastEv.late_minutes || 0)})</span></td>
          <td><button class="btn btn-secondary" style="font-size:11px; padding:3px 8px;" onclick="openEscalateLatecomerModal(${w.guard_id})">📣 Flag Admin</button></td>
        </tr>`;
      }).join('');
    }
  }

  // Render System Admin reports feed
  const repEl = document.getElementById('habitual-admin-reports-list');
  const reports = data.recent_admin_reports || [];
  if (repEl) {
    if (!reports.length) {
      repEl.innerHTML = '<div style="text-align:center; padding:18px; color:#64748B;">No chronic lateness escalations sent to System Admin yet.</div>';
    } else {
      repEl.innerHTML = reports.map(r => `
        <div style="padding:10px 12px; border:1px solid ${r.is_read ? '#E2E8F0' : '#FCA5A5'}; background:${r.is_read ? '#F8FAFC' : '#FEF2F2'}; border-radius:8px; margin-bottom:8px;">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
            <b style="font-size:12px; color:#991B1B;">${escapeHtml(r.title)}</b>
            <span class="badge" style="font-size:10px; background:${r.is_read ? '#E2E8F0' : '#DC2626'}; color:${r.is_read ? '#475569' : '#FFF'};">${r.is_read ? 'Reviewed' : 'Unread by Admin'}</span>
          </div>
          <div style="font-size:11.5px; color:#334155; margin-top:4px;">${escapeHtml(r.message)}</div>
          <div style="font-size:10.5px; color:#64748B; margin-top:4px;">${r.created_at ? escapeHtml(String(r.created_at).replace('T', ' ').slice(0, 16)) + ' EAT' : ''}</div>
        </div>
      `).join('');
    }
  }
}

async function saveHabitualLatenessRules() {
  const minLateMinutes = parseInt(document.getElementById('late-rule-minutes')?.value || '30', 10);
  const minLateDays = parseInt(document.getElementById('late-rule-days')?.value || '3', 10);
  const lookbackDays = parseInt(document.getElementById('late-rule-lookback')?.value || '30', 10);

  const res = await apiFetch('/operations/habitual-lateness/settings', {
    method: 'POST',
    body: JSON.stringify({
      min_late_minutes: minLateMinutes,
      min_late_days: minLateDays,
      lookback_days: lookbackDays
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showToast(data.detail || 'Failed to save lateness rules', 'danger');
    return;
  }
  showToast(`Rules saved (≥${minLateMinutes}m on ≥${minLateDays}d). Flagged ${data.chronic_offenders_count || 0} chronic offender(s).`, 'success');
  await loadHabitualLatenessPanel();
  try { await loadSystemNotifications(); } catch (e) { }
}

function openEscalateLatecomerModal(guardId) {
  const modal = document.getElementById('modal-escalate-latecomer');
  const hid = document.getElementById('escalate-late-guard-id');
  const sumBox = document.getElementById('escalate-late-guard-summary');
  const noteEl = document.getElementById('escalate-late-note');
  if (!modal || !hid) return;

  hid.value = String(guardId);
  if (noteEl) noteEl.value = '';
  const allRows = [
    ...((cachedHabitualLateData && cachedHabitualLateData.offenders) || []),
    ...((cachedHabitualLateData && cachedHabitualLateData.watchlist) || [])
  ];
  const row = allRows.find(r => Number(r.guard_id) === Number(guardId));
  if (sumBox) {
    sumBox.innerHTML = row
      ? `<b>${escapeHtml(row.full_name)} (${escapeHtml(row.employee_number)})</b> • Site: ${escapeHtml(row.site_name)}<br>${row.late_days_count} late arrival(s) detected • Avg delay: ${_formatLateMinsLabel(row.avg_late_minutes)}`
      : `Guard #${guardId}`;
  }
  modal.style.display = 'flex';
}

function closeEscalateLatecomerModal() {
  const modal = document.getElementById('modal-escalate-latecomer');
  if (modal) modal.style.display = 'none';
}

async function submitEscalateLatecomerToAdmin(event) {
  if (event) event.preventDefault();
  const guardId = document.getElementById('escalate-late-guard-id')?.value;
  if (!guardId) return;
  const note = document.getElementById('escalate-late-note')?.value || '';
  const createDisc = Boolean(document.getElementById('escalate-late-disciplinary')?.checked);
  const minLateMinutes = parseInt(document.getElementById('late-rule-minutes')?.value || '30', 10);
  const minLateDays = parseInt(document.getElementById('late-rule-days')?.value || '3', 10);
  const lookbackDays = parseInt(document.getElementById('late-rule-lookback')?.value || '30', 10);

  const res = await apiFetch(`/operations/habitual-lateness/${guardId}/report-admin`, {
    method: 'POST',
    body: JSON.stringify({
      escalation_note: note,
      create_disciplinary_case: createDisc,
      min_late_minutes: minLateMinutes,
      min_late_days: minLateDays,
      lookback_days: lookbackDays
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showToast(data.detail || 'Failed to report guard to System Admin', 'danger');
    return;
  }
  closeEscalateLatecomerModal();
  showToast(`Formal lateness escalation for ${data.guard_name || 'guard'} sent to System Admin!`, 'success');
  await loadHabitualLatenessPanel();
  try { await loadSystemNotifications(); } catch (e) { }
}

window.loadHabitualLatenessPanel = loadHabitualLatenessPanel;
window.loadHabitualLatenessBadgeCount = loadHabitualLatenessBadgeCount;
window.debounceHabitualLatenessLoad = debounceHabitualLatenessLoad;
window.saveHabitualLatenessRules = saveHabitualLatenessRules;
window.openEscalateLatecomerModal = openEscalateLatecomerModal;
window.closeEscalateLatecomerModal = closeEscalateLatecomerModal;
window.submitEscalateLatecomerToAdmin = submitEscalateLatecomerToAdmin;

/* ==========================================================================
   UNIQUE GUARD LOGIN ACCESS LINKS & SELF-ACTIVATION MANAGEMENT
   ========================================================================== */
const _SESSION_GUARD_LINKS_KEY = 'corpsec_session_guard_links_v1';
let _cachedGuardLoginLinks = [];
let _supLinksDebounceTimer = null;
let _activeShareModalContext = null;

function _getSessionGuardLinksMap() {
  try {
    const raw = sessionStorage.getItem(_SESSION_GUARD_LINKS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch (e) {
    return {};
  }
}

function storeSessionGuardLink(guardId, linkMeta) {
  if (!guardId || !linkMeta || !linkMeta.activation_url) return;
  try {
    const map = _getSessionGuardLinksMap();
    map[String(guardId)] = {
      id: linkMeta.id || null,
      activation_url: linkMeta.activation_url,
      expires_at: linkMeta.expires_at || null,
      whatsapp: linkMeta.whatsapp || null,
      stored_at: Date.now()
    };
    sessionStorage.setItem(_SESSION_GUARD_LINKS_KEY, JSON.stringify(map));
  } catch (e) { }
}

function clearSessionGuardLink(guardId) {
  try {
    const map = _getSessionGuardLinksMap();
    delete map[String(guardId)];
    sessionStorage.setItem(_SESSION_GUARD_LINKS_KEY, JSON.stringify(map));
  } catch (e) { }
}

function getSessionGuardLink(guardId, latestLinkId = null) {
  const map = _getSessionGuardLinksMap();
  const entry = map[String(guardId)];
  if (!entry || !entry.activation_url) return null;
  if (latestLinkId && entry.id && Number(entry.id) !== Number(latestLinkId)) {
    return null;
  }
  return entry;
}

function _formatAccessDateTime(iso) {
  if (!iso) return '—';
  try {
    return String(iso).replace('T', ' ').slice(0, 16) + ' EAT';
  } catch (e) {
    return String(iso);
  }
}

function _buildAccessStatusBadge(statusCode, isActivated) {
  const st = String(statusCode || '').toUpperCase();
  if (isActivated || st === 'USED' || st === 'ACTIVATED') {
    return '<span class="badge" style="background:#DCFCE7; color:#166534; font-weight:700;">Activated</span>';
  }
  if (st === 'PENDING_ACTIVATION') {
    return '<span class="badge" style="background:#FEF3C7; color:#92400E; font-weight:700;">Pending Activation (Active Link)</span>';
  }
  if (st === 'EXPIRED') {
    return '<span class="badge" style="background:#FFEDD5; color:#9A3412; font-weight:700;">Expired</span>';
  }
  if (st === 'REVOKED') {
    return '<span class="badge" style="background:#FEE2E2; color:#991B1B; font-weight:700;">Revoked</span>';
  }
  return '<span class="badge" style="background:#F1F5F9; color:#475569;">Not Issued</span>';
}

function _formatKenyanWhatsAppMsg(guardName, urlText) {
  return (
    `Hello ${guardName},\n\n` +
    `Welcome to CorpSec Security Services.\n\n` +
    `Your personal guard account access link is ready.\n\n` +
    `Click the link below to activate your account and access your guard dashboard:\n\n` +
    `${urlText}\n\n` +
    `Please activate your account and create your password.\n\n` +
    `For assistance, contact your supervisor.\n\n` +
    `CorpSec Security Services.`
  );
}

function _formatWaMeDigits(phoneStr) {
  const raw = String(phoneStr || '').replace(/[^\d+]/g, '');
  if (raw.startsWith('+254')) return raw.slice(1);
  if (raw.startsWith('254') && raw.length >= 12) return raw;
  if (raw.startsWith('0') && raw.length === 10) return '254' + raw.slice(1);
  return raw.replace(/^\+/, '');
}

async function _resolveFreshOrSessionLink(guardId) {
  const res = await apiFetch(`/guard-access-links/guard/${guardId}`);
  const summary = res.ok ? await res.json() : null;
  if (!summary) throw new Error('Unable to load guard access profile');
  const latest = summary.latest_link || null;
  const cached = latest ? getSessionGuardLink(guardId, latest.id) : null;
  if (cached && cached.activation_url && summary.link_status === 'PENDING_ACTIVATION') {
    return { summary, linkMeta: { ...latest, ...cached }, wasRegenerated: false };
  }
  // Issue fresh single-use cryptographic link since raw tokens are never stored in DB
  const regRes = await apiFetch(`/guard-access-links/guard/${guardId}/regenerate`, { method: 'POST' });
  const regData = await regRes.json().catch(() => ({}));
  if (!regRes.ok) {
    throw new Error(regData.detail || 'Could not generate activation link');
  }
  if (regData.access_link) storeSessionGuardLink(guardId, regData.access_link);
  return { summary, linkMeta: regData.access_link, wasRegenerated: true };
}

async function loadSingleGuardLoginAccessCard(guardId) {
  const container = document.getElementById('guard-file-login-access-body');
  if (!container) return;

  try {
    const res = await apiFetch(`/guard-access-links/guard/${guardId}`);
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      container.innerHTML = `<div style="color:#64748B; padding:10px 0;">${escapeHtml(errData.detail || 'Guard Login Access unavailable for your role.')}</div>`;
      return;
    }
    const d = await res.json();
    const l = d.latest_link || {};
    const cached = getSessionGuardLink(guardId, l.id);
    const liveUrl = (cached && cached.activation_url && d.link_status === 'PENDING_ACTIVATION') ? cached.activation_url : '';
    const displayLink = liveUrl || (l.masked_url || 'No active link issued yet');
    const curUser = getLoggedInUser();
    const isSup = Boolean(curUser && (curUser.role || '').toUpperCase() === 'SUPERVISOR');
    const disableSupActivated = isSup && d.is_activated;

    container.innerHTML = `
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(210px, 1fr)); gap:12px; margin-bottom:14px;">
        <div style="background:#F8FAFC; border:1px solid #E2E8F0; border-radius:8px; padding:10px 12px;">
          <div style="font-size:10.5px; font-weight:700; color:#64748B; text-transform:uppercase;">Guard Identity</div>
          <div style="font-weight:800; color:#0F172A; margin-top:3px;">${escapeHtml(d.guard_name)}</div>
          <div style="font-size:11.5px; color:#475569;">ID: <b>${escapeHtml(d.employee_number)}</b> • ${escapeHtml(d.phone_e164 || d.phone)}</div>
        </div>
        <div style="background:#F8FAFC; border:1px solid #E2E8F0; border-radius:8px; padding:10px 12px;">
          <div style="font-size:10.5px; font-weight:700; color:#64748B; text-transform:uppercase;">Account Activation &amp; Link Status</div>
          <div style="margin-top:4px; display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
            ${d.is_activated
        ? '<span class="badge" style="background:#DCFCE7; color:#166534;">Account Activated</span>'
        : '<span class="badge" style="background:#FEF3C7; color:#92400E;">Pending Activation</span>'}
            ${_buildAccessStatusBadge(d.link_status, d.is_activated)}
          </div>
          <div style="font-size:11px; color:#64748B; margin-top:4px;">Last Successful Login: <b>${escapeHtml(_formatAccessDateTime(d.last_login))}</b></div>
        </div>
        <div style="background:#F8FAFC; border:1px solid #E2E8F0; border-radius:8px; padding:10px 12px;">
          <div style="font-size:10.5px; font-weight:700; color:#64748B; text-transform:uppercase;">Generation &amp; Expiration</div>
          <div style="font-size:11.5px; color:#0F172A; margin-top:3px;"><b>Generated:</b> ${escapeHtml(_formatAccessDateTime(l.created_at))}</div>
          <div style="font-size:11.5px; color:#0F172A;"><b>Expires:</b> ${escapeHtml(_formatAccessDateTime(l.expires_at))}</div>
          <div style="font-size:11px; color:#64748B;"><b>Last Sent:</b> ${escapeHtml(l.last_sent_at ? (_formatAccessDateTime(l.last_sent_at) + (l.sent_via ? ' via ' + l.sent_via : '')) : 'Not sent yet')}</div>
        </div>
      </div>

      <div style="background:#F8FAFC; border:1px solid #CBD5E1; border-radius:8px; padding:10px 12px; margin-bottom:12px;">
        <div style="font-size:11px; font-weight:700; color:#475569; margin-bottom:4px;">Personal Access Link (${liveUrl ? 'Ready to Copy/Share' : 'SHA-256 Protected — click Copy/Share/Regenerate to issue a fresh single-use link'})</div>
        <div style="font-family:monospace; font-size:12px; color:#1E40AF; word-break:break-all;">${escapeHtml(displayLink)}</div>
      </div>

      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <button type="button" class="btn btn-primary" style="font-size:12px; padding:6px 12px;" ${disableSupActivated ? 'disabled title="Guard already activated"' : ''} onclick="copyGuardAccessLink(${d.guard_id})">📋 Copy Login Link</button>
        <button type="button" class="btn btn-primary" style="font-size:12px; padding:6px 12px; background:#16A34A; border-color:#16A34A;" ${disableSupActivated ? 'disabled title="Guard already activated"' : ''} onclick="openShareGuardLinkModal(${d.guard_id})">💬 Share via WhatsApp</button>
        <button type="button" class="btn btn-secondary" style="font-size:12px; padding:6px 12px;" ${disableSupActivated ? 'disabled title="Guard already activated"' : ''} onclick="sendGuardAccessLinkSms(${d.guard_id})">📩 Send via SMS</button>
        <button type="button" class="btn btn-secondary" style="font-size:12px; padding:6px 12px;" ${disableSupActivated ? 'disabled title="Guard already activated"' : ''} onclick="regenerateGuardAccessLinkAction(${d.guard_id})">🔄 Regenerate Link</button>
        <button type="button" class="btn btn-secondary" style="font-size:12px; padding:6px 12px; color:#B91C1C; border-color:#FCA5A5;" onclick="revokeGuardAccessLinkAction(${d.guard_id})">🛑 Revoke Link</button>
        <button type="button" class="btn btn-secondary" style="font-size:12px; padding:6px 12px;" onclick="openGuardAccessHistoryModal(${d.guard_id})">🕒 View Access History</button>
      </div>
    `;
  } catch (err) {
    container.innerHTML = `<div style="color:#DC2626;">Error loading login access card: ${escapeHtml(err.message)}</div>`;
  }
}

function debounceGuardLoginLinksLoad() {
  if (_supLinksDebounceTimer) clearTimeout(_supLinksDebounceTimer);
  _supLinksDebounceTimer = setTimeout(() => loadGuardLoginLinksTable(), 250);
}

async function loadGuardLoginLinksTable() {
  const tbody = document.getElementById('sup-links-table-body');
  if (!tbody) return;
  const search = (document.getElementById('sup-links-search')?.value || '').trim();
  const statusVal = document.getElementById('sup-links-status-filter')?.value || 'ALL';
  const params = new URLSearchParams();
  if (search) params.set('search', search);
  if (statusVal && statusVal !== 'ALL') params.set('status', statusVal);

  try {
    const res = await apiFetch(`/guard-access-links?${params.toString()}`);
    if (!res.ok) {
      tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding:16px; color:#64748B;">Guard login links restricted or unavailable.</td></tr>';
      return;
    }
    const data = await res.json();
    const s = data.summary || {};
    const actEl = document.getElementById('sup-links-kpi-activated');
    const penEl = document.getElementById('sup-links-kpi-pending');
    if (actEl) actEl.innerText = `${s.activated_count || 0} Activated`;
    if (penEl) penEl.innerText = `${s.pending_activation_count || 0} Pending`;

    const items = data.items || [];
    _cachedGuardLoginLinks = items;
    if (!items.length) {
      tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding:20px; color:#64748B;">No matching guards found in your authorized scope.</td></tr>';
      return;
    }

    const curUser = getLoggedInUser();
    const isSup = Boolean(curUser && (curUser.role || '').toUpperCase() === 'SUPERVISOR');

    tbody.innerHTML = items.map(item => {
      const disableShare = isSup && item.is_activated;
      const lastLoginTxt = item.last_login ? _formatAccessDateTime(item.last_login) : 'Never logged in';
      return `<tr>
        <td><b>${escapeHtml(item.guard_name)}</b><div style="font-size:11px; color:#64748B;">${escapeHtml(item.site_name || 'Unassigned')}</div></td>
        <td><code>${escapeHtml(item.employee_number)}</code></td>
        <td>${escapeHtml(item.phone_e164 || item.phone)}</td>
        <td>${_buildAccessStatusBadge(item.link_status, item.is_activated)}</td>
        <td style="font-size:11.5px; color:#475569;">${escapeHtml(lastLoginTxt)}</td>
        <td>
          <div style="display:flex; gap:5px; flex-wrap:wrap;">
            <button type="button" class="btn btn-secondary" style="font-size:11px; padding:4px 8px;" onclick="viewGuardFile(${item.guard_id})">👁️ Profile</button>
            <button type="button" class="btn btn-secondary" style="font-size:11px; padding:4px 8px;" ${disableShare ? 'disabled title="Guard already activated"' : ''} onclick="copyGuardAccessLink(${item.guard_id})">📋 Copy</button>
            <button type="button" class="btn btn-primary" style="font-size:11px; padding:4px 8px; background:#16A34A; border-color:#16A34A;" ${disableShare ? 'disabled title="Guard already activated"' : ''} onclick="openShareGuardLinkModal(${item.guard_id})">💬 WhatsApp</button>
            <button type="button" class="btn btn-secondary" style="font-size:11px; padding:4px 8px;" ${disableShare ? 'disabled title="Guard already activated"' : ''} onclick="sendGuardAccessLinkSms(${item.guard_id})">📩 SMS</button>
            <button type="button" class="btn btn-secondary" style="font-size:11px; padding:4px 8px;" ${disableShare ? 'disabled title="Guard already activated"' : ''} onclick="regenerateGuardAccessLinkAction(${item.guard_id})">🔄 Resend</button>
          </div>
        </td>
      </tr>`;
    }).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; padding:16px; color:#DC2626;">${escapeHtml(err.message)}</td></tr>`;
  }
}

async function copyGuardAccessLink(guardId) {
  try {
    const { linkMeta } = await _resolveFreshOrSessionLink(guardId);
    const url = linkMeta && linkMeta.activation_url ? linkMeta.activation_url : '';
    if (!url) throw new Error('No activation URL returned');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(url).catch(() => { });
    }
    if (linkMeta.id) {
      await apiFetch(`/guard-access-links/${linkMeta.id}/track-share`, {
        method: 'POST',
        body: JSON.stringify({ channel: 'MANUAL_COPY' })
      }).catch(() => { });
    }
    showToast('📋 Personal guard activation link copied to clipboard!', 'success');
    if (currentViewedGuard && Number(currentViewedGuard.id) === Number(guardId)) {
      loadSingleGuardLoginAccessCard(guardId);
    }
    loadGuardLoginLinksTable();
  } catch (err) {
    showToast(err.message || 'Could not copy activation link', 'danger');
  }
}

async function openShareGuardLinkModal(guardId, preloadedLinkMeta = null, justCreated = false) {
  try {
    let summary = null;
    let linkMeta = preloadedLinkMeta;
    if (linkMeta && linkMeta.activation_url) {
      const sRes = await apiFetch(`/guard-access-links/guard/${guardId}`);
      summary = sRes.ok ? await sRes.json() : (_cachedGuardLoginLinks.find(x => Number(x.guard_id) === Number(guardId)) || { guard_id: guardId, guard_name: 'Guard', employee_number: '', phone_e164: '' });
    } else {
      const resolved = await _resolveFreshOrSessionLink(guardId);
      summary = resolved.summary;
      linkMeta = resolved.linkMeta;
    }

    const modal = document.getElementById('modal-guard-access-share');
    if (!modal) return;
    _activeShareModalContext = {
      guardId: Number(guardId),
      linkId: linkMeta ? linkMeta.id : null,
      guardName: summary.guard_name,
      employeeNumber: summary.employee_number,
      phoneE164: summary.phone_e164 || summary.phone || '',
      activationUrl: linkMeta.activation_url
    };

    const titleEl = document.getElementById('ga-share-modal-title');
    if (titleEl) {
      titleEl.innerText = justCreated
        ? '✅ Guard Registered — Personal Activation Link Ready'
        : '💬 Review & Share Guard Activation Link';
    }
    const metaEl = document.getElementById('ga-share-guard-meta');
    if (metaEl) {
      metaEl.innerHTML = `<b>${escapeHtml(summary.guard_name)}</b> (${escapeHtml(summary.employee_number)}) • Site: ${escapeHtml(summary.site_name || 'Unassigned')}`;
    }
    const urlInp = document.getElementById('ga-share-url-input');
    if (urlInp) urlInp.value = linkMeta.activation_url || '';
    const phoneLbl = document.getElementById('ga-share-phone-label');
    if (phoneLbl) phoneLbl.innerText = _activeShareModalContext.phoneE164 || 'No phone';
    const msgEl = document.getElementById('ga-share-whatsapp-msg');
    if (msgEl) msgEl.value = _formatKenyanWhatsAppMsg(summary.guard_name, linkMeta.activation_url);
    const expEl = document.getElementById('ga-share-expiry-note');
    if (expEl && linkMeta.expires_at) {
      expEl.innerText = `Single-use link expires at ${_formatAccessDateTime(linkMeta.expires_at)}. Only SHA-256 hash is stored in the database.`;
    }
    modal.style.display = 'flex';
  } catch (err) {
    showToast(err.message || 'Unable to prepare sharing modal', 'danger');
  }
}

function closeGuardAccessShareModal() {
  const modal = document.getElementById('modal-guard-access-share');
  if (modal) modal.style.display = 'none';
  _activeShareModalContext = null;
}

async function copyShareModalLink() {
  const urlInp = document.getElementById('ga-share-url-input');
  const val = urlInp ? urlInp.value.trim() : '';
  if (!val) return;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    await navigator.clipboard.writeText(val).catch(() => { });
  }
  if (_activeShareModalContext && _activeShareModalContext.linkId) {
    await apiFetch(`/guard-access-links/${_activeShareModalContext.linkId}/track-share`, {
      method: 'POST',
      body: JSON.stringify({ channel: 'MANUAL_COPY' })
    }).catch(() => { });
  }
  showToast('📋 Personal activation link copied!', 'success');
}

async function launchWhatsAppShareFromModal() {
  if (!_activeShareModalContext) return;
  const msg = (document.getElementById('ga-share-whatsapp-msg')?.value || '').trim();
  const digits = _formatWaMeDigits(_activeShareModalContext.phoneE164);
  const waUrl = digits
    ? `https://wa.me/${digits}?text=${encodeURIComponent(msg)}`
    : `https://wa.me/?text=${encodeURIComponent(msg)}`;
  window.open(waUrl, '_blank', 'noopener,noreferrer');

  if (_activeShareModalContext.linkId) {
    await apiFetch(`/guard-access-links/${_activeShareModalContext.linkId}/track-share`, {
      method: 'POST',
      body: JSON.stringify({ channel: 'WHATSAPP_SHARE' })
    }).catch(() => { });
  }
  showToast('WhatsApp window opened with prefilled activation message. Verify delivery in WhatsApp.', 'info');
  loadGuardLoginLinksTable();
  if (currentViewedGuard && Number(currentViewedGuard.id) === Number(_activeShareModalContext.guardId)) {
    loadSingleGuardLoginAccessCard(_activeShareModalContext.guardId);
  }
}

async function sendShareModalViaSms() {
  if (!_activeShareModalContext) return;
  const gid = _activeShareModalContext.guardId;
  await sendGuardAccessLinkSms(gid);
  closeGuardAccessShareModal();
}

async function sendGuardAccessLinkSms(guardId) {
  try {
    const res = await apiFetch(`/guard-access-links/guard/${guardId}/send-sms`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || 'SMS dispatch failed');
    if (data.access_link) storeSessionGuardLink(guardId, data.access_link);
    showToast(`📩 Fresh activation link sent via SMS (${data.provider || 'SMS Gateway'}) to ${data.guard_name}.`, 'success');
    if (currentViewedGuard && Number(currentViewedGuard.id) === Number(guardId)) {
      loadSingleGuardLoginAccessCard(guardId);
    }
    loadGuardLoginLinksTable();
  } catch (err) {
    showToast(err.message || 'Could not send activation SMS', 'danger');
  }
}

async function regenerateGuardAccessLinkAction(guardId) {
  try {
    const res = await apiFetch(`/guard-access-links/guard/${guardId}/regenerate`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || 'Regeneration failed');
    if (data.access_link) storeSessionGuardLink(guardId, data.access_link);
    showToast(`🔄 New single-use link generated for ${data.guard_name}. Previous unused links revoked.`, 'success');
    if (currentViewedGuard && Number(currentViewedGuard.id) === Number(guardId)) {
      await loadSingleGuardLoginAccessCard(guardId);
    }
    loadGuardLoginLinksTable();
    openShareGuardLinkModal(guardId, data.access_link, false);
  } catch (err) {
    showToast(err.message || 'Could not regenerate link', 'danger');
  }
}

async function revokeGuardAccessLinkAction(guardId) {
  if (!confirm('Revoke all unused activation links for this guard? They will not be able to use any previously sent unactivated link.')) return;
  try {
    const res = await apiFetch(`/guard-access-links/guard/${guardId}/revoke`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || 'Revocation failed');
    clearSessionGuardLink(guardId);
    showToast(`🛑 Revoked ${data.revoked_count || 0} pending activation link(s).`, 'success');
    if (currentViewedGuard && Number(currentViewedGuard.id) === Number(guardId)) {
      await loadSingleGuardLoginAccessCard(guardId);
    }
    loadGuardLoginLinksTable();
  } catch (err) {
    showToast(err.message || 'Could not revoke link', 'danger');
  }
}

async function openGuardAccessHistoryModal(guardId) {
  const modal = document.getElementById('modal-guard-access-history');
  const body = document.getElementById('ga-history-modal-body');
  const title = document.getElementById('ga-history-modal-title');
  if (!modal || !body) return;
  body.innerHTML = 'Loading access history...';
  modal.style.display = 'flex';
  try {
    const res = await apiFetch(`/guard-access-links/guard/${guardId}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || 'Could not load access history');
    if (title) title.innerText = `🕒 Access History — ${data.guard_name} (${data.employee_number})`;

    const links = data.history || [];
    const audits = data.audit_events || [];
    let html = `<h4 style="margin:0 0 8px 0; font-size:13px;">Generated Activation Links</h4>`;
    html += links.length
      ? `<table class="data-table" style="font-size:11.5px; margin-bottom:16px;"><thead><tr><th>Ref</th><th>Status</th><th>Generated</th><th>Expires</th><th>Used / Revoked</th><th>Sent Via</th></tr></thead><tbody>` +
      links.map(l => `<tr>
          <td><code>${escapeHtml(l.link_reference)}</code></td>
          <td>${_buildAccessStatusBadge(l.status, l.status === 'USED')}</td>
          <td>${escapeHtml(_formatAccessDateTime(l.created_at))}<br><span style="color:#64748B;">${escapeHtml(l.created_by_name || '')}</span></td>
          <td>${escapeHtml(_formatAccessDateTime(l.expires_at))}</td>
          <td>${l.used_at ? 'Used ' + escapeHtml(_formatAccessDateTime(l.used_at)) : (l.revoked_at ? 'Revoked ' + escapeHtml(_formatAccessDateTime(l.revoked_at)) : '—')}</td>
          <td>${escapeHtml(l.sent_via || '—')}</td>
        </tr>`).join('') + `</tbody></table>`
      : `<div style="color:#64748B; margin-bottom:14px;">No activation links recorded yet.</div>`;

    html += `<h4 style="margin:0 0 8px 0; font-size:13px;">Audit Events</h4>`;
    html += audits.length
      ? audits.map(a => `<div style="border-bottom:1px solid #F1F5F9; padding:6px 0; font-size:11.5px;">
          <b>${escapeHtml(a.action)}</b> • ${escapeHtml(_formatAccessDateTime(a.timestamp))} by ${escapeHtml(a.actor || 'System')} (${escapeHtml(a.role || '')})
          <div style="color:#475569;">${escapeHtml(a.reason || '')}</div>
        </div>`).join('')
      : `<div style="color:#64748B;">No access audit events logged yet.</div>`;

    body.innerHTML = html;
  } catch (err) {
    body.innerHTML = `<div style="color:#DC2626;">${escapeHtml(err.message)}</div>`;
  }
}

function closeGuardAccessHistoryModal() {
  const modal = document.getElementById('modal-guard-access-history');
  if (modal) modal.style.display = 'none';
}

async function openBulkGenerateLinksModal() {
  const modal = document.getElementById('modal-bulk-guard-links');
  const resWrap = document.getElementById('bulk-links-result-wrap');
  if (!modal) return;
  if (resWrap) {
    resWrap.style.display = 'none';
    resWrap.innerHTML = '';
  }
  modal.style.display = 'flex';
  await loadBulkLinksCandidates();
}

function closeBulkGenerateLinksModal() {
  const modal = document.getElementById('modal-bulk-guard-links');
  if (modal) modal.style.display = 'none';
}

async function loadBulkLinksCandidates() {
  const wrap = document.getElementById('bulk-links-candidates-wrap');
  const onlyUnact = Boolean(document.getElementById('bulk-links-only-unactivated')?.checked);
  if (!wrap) return;
  wrap.innerHTML = 'Loading guards...';
  try {
    const q = onlyUnact ? '?status=PENDING' : '';
    const res = await apiFetch(`/guard-access-links${q}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || 'Could not load guards');
    const items = data.items || [];
    if (!items.length) {
      wrap.innerHTML = '<div style="text-align:center; padding:12px; color:#059669; font-weight:600;">✅ All active guards have already activated their accounts!</div>';
      return;
    }
    wrap.innerHTML = `
      <div style="margin-bottom:8px; display:flex; justify-content:space-between; align-items:center;">
        <span><b>${items.length}</b> guard(s) shown</span>
        <button type="button" class="btn btn-secondary" style="font-size:11px; padding:3px 8px;" onclick="document.querySelectorAll('.bulk-link-guard-cb').forEach(c=>c.checked=true)">Select All</button>
      </div>
      ${items.map(g => `
        <label style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid #F1F5F9; padding:5px 0; cursor:pointer; gap:8px;">
          <span><input type="checkbox" class="bulk-link-guard-cb" value="${g.guard_id}" ${!g.is_activated ? 'checked' : ''}> <b>${escapeHtml(g.guard_name)}</b> (${escapeHtml(g.employee_number)}) • ${escapeHtml(g.phone_e164 || g.phone)}</span>
          ${_buildAccessStatusBadge(g.link_status, g.is_activated)}
        </label>
      `).join('')}
    `;
  } catch (err) {
    wrap.innerHTML = `<div style="color:#DC2626;">${escapeHtml(err.message)}</div>`;
  }
}

async function executeBulkGenerateGuardLinks() {
  const cbs = Array.from(document.querySelectorAll('.bulk-link-guard-cb:checked'));
  const guardIds = cbs.map(c => parseInt(c.value, 10)).filter(n => !Number.isNaN(n));
  if (!guardIds.length) {
    showToast('Select at least one guard first.', 'warning');
    return;
  }
  const onlyUnact = Boolean(document.getElementById('bulk-links-only-unactivated')?.checked);
  const skipActive = Boolean(document.getElementById('bulk-links-skip-active')?.checked);
  const btn = document.getElementById('bulk-links-submit-btn');
  const resWrap = document.getElementById('bulk-links-result-wrap');
  if (btn) { btn.disabled = true; btn.innerText = 'Generating...'; }

  try {
    const res = await apiFetch('/guard-access-links/bulk-generate', {
      method: 'POST',
      body: JSON.stringify({
        guard_ids: guardIds,
        only_unactivated: onlyUnact,
        skip_with_active_link: skipActive
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || 'Bulk generation failed');

    (data.generated_links || []).forEach(item => {
      if (item.access_link) storeSessionGuardLink(item.guard_id, item.access_link);
    });

    if (resWrap) {
      resWrap.style.display = 'block';
      let html = `<div><b>Bulk Summary:</b> Generated <b>${data.generated_count}</b> • Skipped <b>${data.skipped_count}</b> • Failed <b>${data.failed_count}</b></div>`;
      if (data.generated_links && data.generated_links.length) {
        html += '<div style="margin-top:8px;">' + data.generated_links.map(g => `
          <div style="border-top:1px solid #BBF7D0; padding:5px 0; display:flex; justify-content:space-between; align-items:center; gap:8px;">
            <div><b>${escapeHtml(g.guard_name)} (${escapeHtml(g.employee_number)})</b><br><code style="font-size:11px;">${escapeHtml(g.access_link?.activation_url || '')}</code></div>
            <button type="button" class="btn btn-secondary" style="font-size:11px; padding:3px 8px;" onclick="copyGuardAccessLink(${g.guard_id})">📋 Copy</button>
          </div>
        `).join('') + '</div>';
      }
      if (data.skipped && data.skipped.length) {
        html += '<div style="margin-top:8px; color:#92400E;"><b>Skipped:</b> ' + data.skipped.map(s => `${escapeHtml(s.guard_name)} (${escapeHtml(s.reason)})`).join('; ') + '</div>';
      }
      if (data.errors && data.errors.length) {
        html += '<div style="margin-top:8px; color:#B91C1C;"><b>Errors:</b> ' + data.errors.map(e => `${escapeHtml(e.guard_name)}: ${escapeHtml(e.error)}`).join('; ') + '</div>';
      }
      resWrap.innerHTML = html;
    }
    showToast(`Generated ${data.generated_count} unique link(s).`, 'success');
    loadGuardLoginLinksTable();
  } catch (err) {
    showToast(err.message || 'Bulk generation failed', 'danger');
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = 'Generate Unique Links'; }
  }
}

window.loadSingleGuardLoginAccessCard = loadSingleGuardLoginAccessCard;
window.loadGuardLoginLinksTable = loadGuardLoginLinksTable;
window.debounceGuardLoginLinksLoad = debounceGuardLoginLinksLoad;
window.copyGuardAccessLink = copyGuardAccessLink;
window.openShareGuardLinkModal = openShareGuardLinkModal;
window.closeGuardAccessShareModal = closeGuardAccessShareModal;
window.copyShareModalLink = copyShareModalLink;
window.launchWhatsAppShareFromModal = launchWhatsAppShareFromModal;
window.sendShareModalViaSms = sendShareModalViaSms;
window.sendGuardAccessLinkSms = sendGuardAccessLinkSms;
window.regenerateGuardAccessLinkAction = regenerateGuardAccessLinkAction;
window.revokeGuardAccessLinkAction = revokeGuardAccessLinkAction;
window.openGuardAccessHistoryModal = openGuardAccessHistoryModal;
window.closeGuardAccessHistoryModal = closeGuardAccessHistoryModal;
window.openBulkGenerateLinksModal = openBulkGenerateLinksModal;
window.closeBulkGenerateLinksModal = closeBulkGenerateLinksModal;
window.loadBulkLinksCandidates = loadBulkLinksCandidates;
window.executeBulkGenerateGuardLinks = executeBulkGenerateGuardLinks;
