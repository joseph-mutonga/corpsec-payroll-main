import pytest


def test_serve_frontend_index_and_static(client):
    # Test index.html endpoint
    response = client.get("/")
    assert response.status_code == 200
    assert "CORPSEC PAYROLL" in response.text
    assert "Guard Directory" in response.text

    # Guard against unclosed duplicate .brand-header swallowing nav-links
    from html.parser import HTMLParser

    class _SidebarCheck(HTMLParser):
        def __init__(self):
            super().__init__()
            self.depth = 0
            self.in_sidebar = False
            self.sidebar_depth = 0
            self.brand_headers = 0
            self.nav_links_depth = None

        def handle_starttag(self, tag, attrs):
            if tag in {"img", "input", "br", "hr", "meta", "link"}:
                return
            self.depth += 1
            ad = dict(attrs)
            cls = (ad.get("class") or "").split()
            if tag == "aside" and ad.get("id") == "sidebar":
                self.in_sidebar = True
                self.sidebar_depth = self.depth
            elif self.in_sidebar:
                if tag == "div" and "brand-header" in cls:
                    self.brand_headers += 1
                elif tag == "ul" and "nav-links" in cls and self.nav_links_depth is None:
                    self.nav_links_depth = self.depth - self.sidebar_depth

        def handle_endtag(self, tag):
            if self.in_sidebar and tag == "aside" and self.depth == self.sidebar_depth:
                self.in_sidebar = False
            self.depth -= 1

    parser = _SidebarCheck()
    parser.feed(response.text)
    assert parser.brand_headers == 1
    assert parser.nav_links_depth == 1

    # Test static CSS endpoint
    css_resp = client.get("/static/css/styles.css")
    assert css_resp.status_code == 200
    assert "--color-primary" in css_resp.text

    # Test static JS endpoint
    js_resp = client.get("/static/js/app.js")
    assert js_resp.status_code == 200
    assert "switchTab" in js_resp.text


def test_top_bar_buttons_and_modals_existence(client):
    response = client.get("/")
    assert response.status_code == 200
    html = response.text

    # Check top bar buttons
    assert 'onclick="toggleSearchModal()"' in html
    assert 'onclick="toggleNotificationsDropdown(event)"' in html
    assert 'onclick="toggleProfileDropdown(event)"' in html
    assert 'onclick="openRunPayrollModal()"' in html
    assert 'id="nav-item-download-app"' not in html
    assert 'id="settings-download-app-card"' in html

    # Check modals exist in HTML
    assert 'id="modal-search"' in html
    assert 'id="modal-profile"' in html
    assert 'id="modal-confirm-payroll"' in html
    assert 'id="modal-import-csv"' in html
    assert 'id="modal-export-returns"' in html


def test_guard_deactivation_and_archive_ui(client):
    response = client.get("/")
    assert response.status_code == 200
    html = response.text

    # Verify sub-tabs for active roster and deactivated archive
    assert 'id="guard-tab-btn-active"' in html
    assert 'id="guard-tab-btn-inactive"' in html
    assert 'id="guards-subview-active"' in html
    assert 'id="guards-subview-inactive"' in html

    # Verify tables
    assert 'id="guards-table-body"' in html
    assert 'id="inactive-guards-table-body"' in html
    assert 'id="active-guards-tab-badge"' in html
    assert 'id="inactive-guards-tab-badge"' in html

    # Verify modals
    assert 'id="modal-deactivate-guard"' in html
    assert 'id="modal-reactivate-guard"' in html
    assert 'id="deact-guard-reason"' in html

    # Verify JS static app.js exports
    js_resp = client.get("/static/js/app.js")
    assert js_resp.status_code == 200
    js_text = js_resp.text
    assert "switchGuardSubTab" in js_text
    assert "openDeactivateGuardModal" in js_text
    assert "submitDeactivateGuard" in js_text
    assert "openReactivateGuardModal" in js_text
    assert "submitReactivateGuard" in js_text
    assert "filterInactiveGuardsTable" in js_text


def test_site_edit_and_supervisor_assignment_ui(client):
    response = client.get("/")
    assert response.status_code == 200
    html = response.text

    # Verify Edit Site modal & elements exist
    assert 'id="modal-edit-site"' in html
    assert 'id="edit-site-name"' in html
    assert 'id="edit-site-supervisor-select"' in html
    assert 'id="edit-site-daily-rate"' in html
    assert 'id="new-site-supervisor-select"' in html

    # Verify Supervisor Site Allocation Panel exists
    assert 'id="supervisor-assign-sites-panel"' in html
    assert 'id="supervisor-assign-sites-list"' in html
    assert 'saveSupervisorSiteAssignments()' in html

    # Verify JS exports
    js_resp = client.get("/static/js/app.js")
    assert js_resp.status_code == 200
    js_text = js_resp.text
    assert "openEditSiteModal" in js_text
    assert "closeEditSiteModal" in js_text
    assert "handleEditSiteSubmit" in js_text
    assert "openSupervisorAssignSitesPanel" in js_text
    assert "closeSupervisorAssignSitesPanel" in js_text
    assert "saveSupervisorSiteAssignments" in js_text


def test_guards_directory_download_application_section(client):
    response = client.get("/")
    assert response.status_code == 200
    html = response.text

    # Verify download subtab in Guards Directory
    assert 'id="guard-tab-btn-download"' in html
    assert 'switchGuardSubTab(\'download\')' in html
    assert 'id="guards-subview-download"' in html

    # Verify download links and launcher actions inside guards directory
    assert '/api/v1/desktop/download-launcher' in html
    assert '/api/v1/desktop/download-package' in html
    assert 'id="guards-detected-machine-os"' in html
    assert 'id="guard-directory-portal-url"' in html
    assert 'copyGuardPortalUrl()' in html
    assert 'shareGuardPortalWhatsApp()' in html
    assert 'shareGuardPortalSMS()' in html

    # Verify JS exports in app.js
    js_resp = client.get("/static/js/app.js")
    assert js_resp.status_code == 200
    js_text = js_resp.text
    assert "initGuardDirectoryDownloadSection" in js_text
    assert "copyGuardPortalUrl" in js_text
    assert "shareGuardPortalWhatsApp" in js_text
    assert "shareGuardPortalSMS" in js_text

    # Verify Guard Portal (portal.html) download and install section
    portal_resp = client.get("/portal")
    assert portal_resp.status_code == 200
    p_html = portal_resp.text
    assert "Download &amp; Install Guard App" in p_html
    assert "triggerPortalPwaInstall()" in p_html
    assert "Administration Sign In" not in p_html


def test_root_defaults_to_guard_login_without_admin_link(client):
    root_resp = client.get("/")
    assert root_resp.status_code == 200
    html = root_resp.text

    # Guard Login section appears first by default and does not link to administration
    guard_pos = html.find('id="guard-root-login-container"')
    admin_form_pos = html.find('id="unified-login-form"')
    assert guard_pos != -1 and admin_form_pos != -1
    assert guard_pos < admin_form_pos
    assert 'id="link-open-admin-login"' not in html
    assert "Administration Sign In" not in html
    assert '<form id="unified-login-form" onsubmit="handleUnifiedLogin(event)" style="display:none;">' in html

    # Dedicated /admin and /management routes serve cleanly
    for route in ("/admin", "/management"):
        r = client.get(route)
        assert r.status_code == 200
        assert 'id="unified-login-form"' in r.text

    js_resp = client.get("/static/js/app.js")
    assert js_resp.status_code == 200
    assert "handleGuardRootLogin" in js_resp.text
    assert "switchRootLoginMode" in js_resp.text


def test_geofence_audit_replaces_overtime_queue_ui(client):
    response = client.get("/")
    assert response.status_code == 200
    html = response.text

    assert "Geofence &amp; Out-of-Site Location Alerts" in html
    assert 'id="geofence-audit-scroll-wrap"' in html
    assert 'id="geofence-audit-table-body"' in html
    assert 'id="geo-filter-month"' in html
    assert 'id="geo-filter-date"' in html
    assert 'id="geo-threshold-input"' in html
    assert 'id="geo-threshold-save-btn"' in html
    assert 'id="geo-perimeter-badge"' in html
    assert 'id="modal-gps-trail"' in html
    assert 'id="overtime-claims-table-body"' not in html

    js_resp = client.get("/static/js/app.js")
    assert js_resp.status_code == 200
    assert "renderGeofenceAuditQueue" in js_resp.text
    assert "loadGeofenceAudit" in js_resp.text
    assert "saveGeofenceThresholdSetting" in js_resp.text
    assert "updateGeofenceThresholdLabels" in js_resp.text
    assert "selectGeofencePresetMonth" in js_resp.text
    assert "openGpsTrailModal" in js_resp.text
    assert "submitGeofenceDecision" in js_resp.text
    assert "OUT_OF_SITE_GEOFENCE" in js_resp.text

    # Supervisor visibility restrictions for payroll & advance buttons/tabs
    assert 'id="btn-upload-advances-top"' in html
    assert 'id="btn-run-payroll-top"' in html
    assert 'id="sidebar-section-financial"' in html
    assert "btnUploadAdvTop.style.display = 'none'" in js_resp.text
    assert "btnRunPayrollTop.style.display = 'none'" in js_resp.text
    assert "finSectionTitle.style.display = 'none'" in js_resp.text
    assert 'id="amend-guard-salary-group"' in html
    assert 'id="amend-guard-pay-banking-section"' in html
    assert 'id="amend-guard-statutory-section"' in html
    assert "openAmendGuardModal" in js_resp.text


def test_subdomain_login_separation_hooks(client):
    response = client.get("/")
    assert response.status_code == 200
    html = response.text
    assert "is-admin-host" in html
    assert "host.indexOf('admin.') === 0" in html

    js_resp = client.get("/static/js/app.js")
    assert js_resp.status_code == 200
    js_text = js_resp.text
    assert "isAdminSubdomain" in js_text
    assert "isRootGuardOnlyDomain" in js_text
    assert "https://admin.corpsec.store/" in js_text
    assert "https://corpsec.store/" in js_text

    portal_resp = client.get("/portal")
    assert portal_resp.status_code == 200
    assert 'id="portal-admin-signin-link"' not in portal_resp.text
    assert "Administration Sign In" not in portal_resp.text

    portal_js_resp = client.get("/static/js/portal.js")
    assert portal_js_resp.status_code == 200
    p_js = portal_js_resp.text
    assert "maybeRecordScheduledLocationPing" in p_js
    assert "syncAllOfflineQueues" in p_js
    assert "scheduleReconnectSync" in p_js
    assert "GUARD_OFFLINE_SYNCED" in p_js
    assert "watchPosition" in p_js

    sw_resp = client.get("/guard-sw.js")
    assert sw_resp.status_code == 200
    assert "flushOfflineQueuesInSW" in sw_resp.text
    assert "corpsec-guard-sync" in sw_resp.text


def test_company_wide_invoicing_ui(client):
    html = client.get("/").text
    assert 'id="gen-inv-scope"' in html
    assert 'id="gen-inv-company"' in html
    assert 'id="invoice-client-filter"' in html
    assert 'id="gen-inv-sites-summary"' in html

    js_text = client.get("/static/js/app.js").text
    assert "handleGenInvoiceScopeChange" in js_text
    assert "handleGenInvoiceCompanyChange" in js_text
    assert "cachedInvoiceCompanies" in js_text


def test_30min_location_interval_frontend_hooks(client):
    html = client.get("/").text
    assert "30-Min GPS Audit" in html
    assert "30-minute GPS tracking" in html

    portal_js = client.get("/static/js/portal.js").text
    assert "const LOCATION_PING_INTERVAL_MS = 1800000;" in portal_js
    assert "AUTO_30MIN" in portal_js

    sw_js = client.get("/guard-sw.js").text
    assert "AUTO_30MIN" in sw_js


def test_clients_crm_and_all_modals_properly_structured(client):
    from html.parser import HTMLParser

    html = client.get("/").text
    assert 'id="client-edit-address"' in html
    assert 'id="client-edit-city"' in html
    assert 'id="client-edit-contact-name"' in html
    assert 'id="modal-edit-milestone"' in html
    assert 'id="modal-edit-ownership"' in html
    assert 'id="modal-edit-recommendation"' in html
    assert 'id="comp-rec-edit-id"' in html
    assert 'id="modal-edit-service"' in html

    class NestChecker(HTMLParser):
        def __init__(self):
            super().__init__()
            self.stack = []
            self.violations = []

        def handle_starttag(self, tag, attrs):
            el_id = dict(attrs).get("id", "")
            self.stack.append((tag, el_id))
            if el_id.startswith(("panel-", "subtab-", "modal-")) and el_id != "modal-wa-image-preview":
                parents = [pid for _, pid in self.stack[:-1] if pid.startswith(("panel-", "subtab-", "modal-"))]
                if el_id.startswith("subtab-"):
                    bad = [p for p in parents if p.startswith(("subtab-", "modal-"))]
                    if bad:
                        self.violations.append((el_id, bad))
                elif el_id in (
                    "modal-register-client",
                    "modal-client-profile",
                    "modal-create-contract",
                    "modal-renew-contract",
                    "modal-edit-client",
                    "modal-edit-contract",
                    "modal-add-incident",
                    "modal-add-staff",
                    "modal-edit-site",
                ) and parents:
                    self.violations.append((el_id, parents))

        def handle_endtag(self, tag):
            for idx in range(len(self.stack) - 1, -1, -1):
                if self.stack[idx][0] == tag:
                    self.stack.pop(idx)
                    break

    checker = NestChecker()
    checker.feed(html)
    assert checker.violations == []







