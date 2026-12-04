/**
 * CorpSec Guard Portal — Comprehensive Master Terms & Conditions (~15 Standard Pages in Advanced Legal English)
 * Displayed upon initial access via Personal Guard Portal Link and required before Guard Portal entry.
 */
(function (rootScope) {
  'use strict';

  var TERMS_VERSION = '2026-12-03-v1';

  var TERMS_SECTIONS = [
    {
      title: '1. Purpose and Operational Mandate',
      paragraphs: [
        '1.1 Binding Contractual Nature. These Master Terms and Conditions of Digital Telemetry, Geolocation Processing, and Portal Access ("Agreement") constitute a solemn, legally binding instrument entered into between CorpSec Investigations and Guarding Services Limited ("CorpSec", "the Company", "Employer", or "Data Controller") and each duly engaged security operative ("Guard", "Personnel", "Officer", or "Data Subject") seeking electronic entry into the CorpSec Guard Portal, Progressive Web Application, or Android Mobile Companion Application (collectively, "the System").',
        '1.2 Authorized Operational Utilization. Your real-time geolocation coordinates, timestamped shift events, and peripheral hardware telemetry are collected and adjudicated strictly to substantiate verified physical deployment at designated client installations, chronicle rostered duty commencement ("Start Shift") and duty cessation ("End Shift") timestamps, audit periodic patrol presence at thirty-minute intervals, coordinate instantaneous emergency distress dispatch and panic-response mobilization, allocate proximate backup security assets during security contingencies, maintain statutory wage, overtime, and payroll integrity, and furnish immutable proof-of-service assurance to contracted commercial and institutional clients.'
      ]
    },
    {
      title: '2. Explicit Notice of Active-Duty Live Location Tracking',
      paragraphs: [
        '2.1 Unambiguous Telemetry Disclosure. NOTICE: THIS SYSTEM CAPTURES YOUR LIVE GEOGRAPHIC LOCATION WHILE YOU ARE ON DUTY. From the precise instant you execute "Start Shift" (or are duly clocked in by an authorized Site Super Guard or Field Supervisor) until the definitive execution of "End Shift" or automated end-of-shift closure, the System systematically acquires Global Navigation Satellite System (GNSS/GPS) coordinates, horizontal dilution-of-precision accuracy estimates, geofence proximity measurements relative to assigned client coordinates, and device battery status indicators.',
        '2.2 Strict Limitation to Active Duty Shifts. Continuous background telemetry acquisition operates solely and exclusively during active working hours while a Guard occupies an open shift status. Authorized field supervisors, duty operations control-room dispatchers, Human Resources executives, and appointed System Administrators may consult live and historical duty-shift location trails strictly for legitimate security governance, client service validation, emergency rescue dispatch, and payroll verification. Following confirmed execution of "End Shift", scheduled automated duty tracking suspends until commencement of your next authorized duty tour.'
      ]
    },
    {
      title: '3. Definitions, Terminology, and Rules of Legal Construction',
      paragraphs: [
        '3.1 Interpretive Framework. Throughout this Agreement, unless repugnant to the statutory or architectural context, capitalized terms shall carry the precise significations assigned hereunder: (a) "Active Duty Window" denotes the contiguous temporal interval bounded between validated shift commencement via "Start Shift" and validated shift conclusion via "End Shift" or formal supervisory closure; (b) "Application Database" designates collectively the encrypted local handset persistence layers (including Android native SQLite storage and browser IndexedDB storage) residing on the Guard\'s assigned or personal smartphone alongside CorpSec\'s authoritative central relational database; (c) "Geofence Perimeter" denotes the mathematically defined radial locus—customarily two hundred (200) metres unless recalibrated for expansive industrial campuses—anchoring each contracted client site.',
        '3.2 Additional Operational Definitions. Furthermore: (d) "Personal Access Link" signifies the unique, cryptographically hashed URL identifier bound permanently and exclusively to a single individual Guard\'s employee account without inter-Guard transferability; (e) "Thirty-Minute Checkpoint" designates each deterministic 30-minute chronological acquisition cycle occurring during an Active Duty Window; (f) "Synchronization Verification" indicates explicit cryptographic and relational database acknowledgment returned by CorpSec\'s central API verifying durable persistence of offline telemetry prior to local purge eligibility; and (g) statutory references encompass the Data Protection Act, 2019 (Cap. 411C), the Employment Act, 2007, the Private Security Regulation Act, No. 13 of 2016, and the Computer Misuse and Cybercrimes Act, 2018.'
      ]
    },
    {
      title: '4. Condition Precedent and Requirement of Informed Digital Assent',
      paragraphs: [
        '4.1 Mandatory Pre-Entry Acceptance. Full, unreserved, and informed affirmative acceptance of all provisions, notices, and technical mandates contained herein constitutes an indispensable condition precedent to accessing the CorpSec Guard Portal. No Guard shall view live shift assignments, execute Start Shift or End Shift attendance actions, review wage statements, file leave petitions, or transmit field incident reports unless affirmative assent ("I Accept") has been duly executed and cryptographically logged.',
        '4.2 Effect of Declining Terms. Should you elect to select "Decline", access to the CorpSec Guard Portal shall remain strictly withheld; the browser or mobile interface shall remain immobile on this Agreement without executing session authentication or issuing access tokens. Declining portal access does not foreclose physical attendance reporting via your designated Field Supervisor or formal written consultation with Human Resources should you require explanation of statutory data protections prior to onboarding.'
      ]
    },
    {
      title: '5. Exclusivity of Personal Access Links and Credential Stewardship',
      paragraphs: [
        '5.1 Individual Account Isolation. Every Personal Access Link generated by CorpSec is provisioned strictly for one named Guard account, mapped deterministically via SHA-256 digest lookup exclusively to that officer\'s active employee profile. Unlike shared portals, your personal link grants authenticated entry solely to your individual dashboard, roster, attendance controls, and confidential payroll artifacts, preventing cross-access to peer profiles or administrative modules.',
        '5.2 Non-Transferability and Compromise Reporting. You covenant unconditionally never to forward, copy, broadcast, expose, or lend your Personal Access Link to any fellow guard, unauthorized third party, or public forum. All actions committed under a session authenticated through your Personal Access Link—including shift starts, location uploads, and incident dispatches—carry legal attribution to you. Should your mobile handset be stolen, misplaced, forcibly accessed, or compromised, you must notify Field Supervision immediately so your existing link may be revoked without delay.'
      ]
    },
    {
      title: '6. Thirty-Minute Geolocation Cadence and Anti-Clutter Protocol',
      paragraphs: [
        '6.1 Disciplined Thirty-Minute Capture Interval. To achieve verifiable perimeter security governance without imposing disproportionate battery depletion or intrusive sub-minute surveillance, active duty monitoring adheres strictly to a thirty-minute (30-minute) scheduled coordinate recording cadence. Each thirty-minute checkpoint captures satellite latitude, longitude, positional uncertainty radius (accuracy in metres), device battery state, and precise East Africa Time (EAT, UTC+03:00) timestamp.',
        '6.2 Milestone Captures and Elimination of Excessive Polling. Alongside deterministic thirty-minute checkpoints, discrete event-specific coordinate captures execute exclusively upon manual tap of "Start Shift", "End Shift", or emergency incident submission. Rapid sub-interval 2-minute or synthetic 5-minute estimated waypoint interpolation is excluded from active operational tracking workflows so duty trails remain transparent, factual, and faithful to authentic 30-minute physical verifications.'
      ]
    },
    {
      title: '7. Offline Recording, Sleep-Mode Continuity, and Hardware Resilience',
      paragraphs: [
        '7.1 Autonomous Offline Field Architecture. Security posts routinely encompass shielded basements, industrial steel vaults, perimeter outposts, and remote zones experiencing transitory telecommunications blackouts or carrier packet loss. Accordingly, the CorpSec Mobile Application maintains autonomous offline operability. Whenever cellular data or Wi-Fi connectivity is unavailable, clicking "Start Shift", "End Shift", or triggered thirty-minute checkpoints captures the satellite fix directly into the phone\'s protected local Application Database accompanied by an immutable globally unique client identifier (clientUuid) and chronological EAT timestamp.',
        '7.2 Sleep-Mode and Screen-Off Acquisition Safeguards. Within the native CorpSec Android Companion Application, scheduled duty checkpoints utilize operating-system AlarmManager wakeups, partial CPU wake locks, and foreground service safeguards engineered to operate cleanly even when your phone screen is locked or resting in Android Doze sleep mode. Personnel operating mobile web browsers without the dedicated Android package acknowledge that third-party browsers aggressively hibernate background tabs when screens sleep, rendering installation and proper configuration of the official Android APK strongly advisable for uninterrupted overnight shifts.'
      ]
    },
    {
      title: '8. Mandatory Server Verification Prior to Deletion & Three-Day Local Retention',
      paragraphs: [
        '8.1 Zero Premature Erasure Guarantee. Under no operational circumstance shall locally captured geolocation checkpoints or offline shift attendance actions be purged, overwritten prematurely, or marked complete solely upon timer expiration or blind transmission attempts. Every pending record within the phone\'s Application Database remains safely preserved offline and throughout intermittent 3G/4G transport disruptions—immune from arbitrary 5-retry abandonment—until the background synchronization engine establishes verified HTTPS communication with CorpSec\'s primary server.',
        '8.2 Explicit Synchronization Verification and Three-Day Purge Cycle. The phone Application Database marks a local location record as synchronized ONLY after parsing an authoritative HTTP 2xx JSON response from the central system confirming that the record\'s exact unique identifier (clientUuid) has been committed or idempotently verified within the main CorpSec relational database. Once verified synchronization is recorded, the handset retains that historical entry for exactly three (3) calendar days (seventy-two hours) for diagnostic auditability before automatically deleting local verified entries aged beyond three (3) days. Unsynced records remain protected on-device until server ingestion is verified.'
      ]
    },
    {
      title: '9. Authorized Device Permissions and OEM Battery Optimization Standards',
      paragraphs: [
        '9.1 Grant and Preservation of System Permissions. Effective execution of electronic guarding obligations necessitates granting and preserving unimpaired Android/browser permissions upon every duty handset: (a) Location Services enabled with High Accuracy GNSS positioning; (b) Background Location permission ("Allow all the time") on Android 10 (API 29) and higher operating systems so screen-off thirty-minute checks succeed uninterrupted; and (c) Notification permissions permitting visible active-shift foreground service notices where mandated by Android OS architecture.',
        '9.2 Battery Exemption Covenants. Contemporary handset vendors—including Samsung, Xiaomi/Redmi, Tecno, Infinix, Itel, Oppo, Vivo, Realme, and Huawei—embed proprietary power-management daemons ("Adaptive Battery", "Deep Sleeping Apps", "Auto-Start Restrictions", "App Freezer") capable of terminating legitimate shift services overnight. Personnel agree to follow prompted Device Compliance onboarding steps placing CorpSec Guard Portal in "Unrestricted" / "Don\'t optimize" battery tiers during duty periods. Intentional mid-shift permission revocation or deliberate battery killing to conceal absence from post constitutes actionable operational misconduct.'
      ]
    },
    {
      title: '10. Geofence Perimeter Verification and Supervised Contingency Clock-Ins',
      paragraphs: [
        '10.1 Perimeter Distance Validation. Executing "Start Shift" initiates contemporaneous spatial validation measuring geodesic Haversine distance between your device coordinates and your assigned Client Site coordinates. Unless adjusted by explicit contractual variance, routine self-service shift commencement requires presence within two hundred (200) metres of designated site anchors, accounting conservatively for reported horizontal GNSS uncertainty.',
        '10.2 Contingency Channels and Anti-Proxy Mandate. Where severe structural shielding blocks satellite signals or where a deployed Guard does not possess an operational smartphone, attendance must be verified physically on site by an authorized Site Super Guard or Field Supervisor using supervised roll-call protocols. Under no pretext may a Guard leave a registered handset unattended at a client site while departing physically off premises, nor enlist third parties to manipulate "Start Shift" or "End Shift" submissions remotely.'
      ]
    },
    {
      title: '11. Lawful Basis Under the Data Protection Act, 2019 (Republic of Kenya)',
      paragraphs: [
        '11.1 Statutory Principles Adherence. CorpSec processes personal identifying data and duty telemetry strictly in adherence to Section 25 principles codified within the Data Protection Act, 2019 (Act No. 24 of 2019, Laws of Kenya): processing fairly, lawfully, and transparently; limiting collection strictly to explicit security and employment purposes; maintaining minimization and accuracy; enforcing disciplined retention schedules; and upholding robust technical confidentiality.',
        '11.2 Enumerated Legal Bases. All data processing undertaken via the Guard Portal rests squarely upon one or more lawful grounds under Section 30 of the Data Protection Act, 2019: (i) necessity for performing contractual obligations inherent in your engagement as a security operative; (ii) mandatory compliance with Kenyan statutory labour, revenue, social security, health insurance, and Private Security Regulatory Authority accountability legislation; (iii) safeguarding vital life-and-safety interests during violent threats, medical emergencies, or site intrusions; and (iv) legitimate security-verification interests proportionate to uniformed guarding services.'
      ]
    },
    {
      title: '12. Categories of Processed Telemetry and Minimized Metadata',
      paragraphs: [
        '12.1 Exhaustive Enumeration of Collected Fields. During authorized Portal interaction, the System collects solely operational and employment-essential attributes: Guard Employee Number, Full Legal Name, Registered Kenyan Telephone Number (+254/07 normalized), Primary Site Assignment, Rostered Shift Schedule, Start Shift and End Shift timestamps, periodic 30-minute GPS Latitude/Longitude, positional accuracy (metres), movement speed/bearing where exposed natively by hardware sensors, handset battery percentage, link access user-agent diagnostics, and voluntarily submitted leave, off-day, equipment custody, or incident filings.',
        '12.2 Prohibition on Unrelated Intrusive Surveillance. The CorpSec Guard Portal does not access personal contact directories, private SMS inboxes, non-CorpSec browsing histories, personal photographs unrelated to explicit incident uploads, call audio outside authorized company call-center lines, or biometric sensors beyond standard OS session integrity. Geolocation remains confined strictly to shift-duty validation.'
      ]
    },
    {
      title: '13. Client Secrecy, Premise Vulnerability Non-Disclosure, and Confidentiality',
      paragraphs: [
        '13.1 Fiduciary Non-Disclosure Duty. Uniformed security personnel occupy positions of heightened fiduciary trust. Every client site coordinate, client contract detail, staffing complement, shift handover weakness, patrol cadence, access code, CCTV blind spot, and security incident dossier exposed or processed through the System constitutes proprietary confidential information belonging jointly to CorpSec and its protected clientele.',
        '13.2 Perpetual Survival of Secrecy Obligations. Personnel are strictly prohibited from photographing Guard Portal operational screens for external sharing, divulging deployment rosters or client perimeter details to unauthorized outsiders, discussing sensitive incidents on social media platforms, or exploiting site knowledge following redeployment or employment separation. Confidentiality covenants bind personnel indefinitely throughout and subsequent to service.'
      ]
    },
    {
      title: '14. Emergency Mobilization, Panic Alerts, and Field Incident Governance',
      paragraphs: [
        '14.1 Emergency Coordination Reliance. In moments of acute perimeter breach, armed threat, fire, medical trauma, or asset theft, control-room supervisors rely instantaneously upon recent geolocation telemetry and timestamped incident dispatches submitted through the Portal to direct police liaison, medical responders, and proximate backup patrol units accurately to your precise coordinates.',
        '14.2 Accuracy and Integrity of Filings. Every Guard covenants to submit incident, theft, damage, or leave declarations truthfully, objectively, and without malicious distortion or reckless exaggeration. Knowingly dispatching spurious panic alerts, falsifying injury or equipment-loss claims, or suppressing material security breaches committed on watch undermines collective safety and constitutes grounds for immediate disciplinary intervention.'
      ]
    },
    {
      title: '15. Payroll Accuracy, Attendance Reconciliation, and Financial Data Isolation',
      paragraphs: [
        '15.1 Traceable Wage Computation. Accurate Start Shift, End Shift, approved monthly off-day allocations, and authorized leave filings drive automated computation of basic monthly remuneration, reliever allowances, statutory deductions (PAYE, NSSF, SHIF, Housing Levy), mid-month salary advances, and net take-home disbursement—eliminating manual paper-register tampering or unrecorded overtime loss.',
        '15.2 Strict Financial Access Compartmentalization. CorpSec enforces multi-layer cryptographic and role-based authorization boundaries separating private Guard compensation artifacts from operational field views. Your personal payslip history and salary-advance balances remain strictly shielded from unauthorized peers and field supervisors lacking financial authorization. Should any attendance anomaly require human verification—such as involuntary GPS loss or post-shift auto-closure—you retain formal channels to seek documented supervisory correction.'
      ]
    },
    {
      title: '16. Evidentiary Integrity, Anti-Spoofing Covenants, and Cyber Prohibitions',
      paragraphs: [
        '16.1 Prohibition of Coordinate Manipulation. Any deliberate deployment of mock-GPS emulation applications, location-spoofing developer hooks, emulator tunnels, root-level sensor spoofing, man-in-the-middle HTTP packet forging, or device-clock backdating intended to fabricate on-site presence while physically absent constitutes severe fraud and gross misconduct.',
        '16.2 Cybercrime Statutory Compliance. Automated server validation continuously evaluates coordinate plausibility, implied travel velocities (>100 km/h drift flags), horizontal accuracy spikes, and chronological ordering. Unauthorized attempts to decompile CorpSec APK binaries, probe internal API endpoints, conduct brute-force credential enumeration, or disrupt telemetry availability violate the Computer Misuse and Cybercrimes Act, 2018 (Laws of Kenya) and shall trigger summary dismissal alongside criminal complaint referral.'
      ]
    },
    {
      title: '17. Technical Security Architecture, Encryption, and Access Governance',
      paragraphs: [
        '17.1 Cryptographic Transport and Storage Protections. All network transmissions between your handset and CorpSec infrastructure execute exclusively over Transport Layer Security (HTTPS/TLS) encrypted channels rejecting cleartext fallback. Access link secrets utilize cryptographically random >=256-bit entropy verified via irreversible SHA-256 hashing alongside server-keyed sealed storage, while Guard session tokens carry strictly scoped single-guard claims.',
        '17.2 Immutable Administrative Audit Logging. CorpSec records tamper-evident operational audit entries documenting link creation, link access timestamps, Terms & Conditions acceptance confirmation, attendance punch edits, geofence exception reviews, and link revocations—guaranteeing mutual transparency and accountability across guards, supervisors, and corporate administrators.'
      ]
    },
    {
      title: '18. Data Subject Rights, Review Petitions, and Privacy Inquiries',
      paragraphs: [
        '18.1 Statutory Entitlements Under Kenyan Law. Consonant with Section 26 of the Data Protection Act, 2019, you are entitled to transparent disclosure regarding processing purposes, direct inspection of personal attendance and shift telemetry belonging to your profile, and prompt rectification of inaccurate personal registration records (such as telephone number changes or erroneously timed auto-closures backed by verifiable site evidence).',
        '18.2 Dedicated Escalation Channels. Requests concerning personal data verification, correction of shift logs, or replacement of compromised mobile devices may be directed through your assigned Field Supervisor or escalated directly to CorpSec Human Resources and the designated Data Protection Officer via official company administrative channels.'
      ]
    },
    {
      title: '19. Telecommunications Contingencies, Force Majeure, and Liability Boundaries',
      paragraphs: [
        '19.1 External Infrastructure Disclaimers. While CorpSec deploys enterprise cloud redundancy, resilient WorkManager background queues, and offline-first database safeguards to preserve field records cleanly across interruptions, mobile network coverage gaps, atmospheric satellite attenuation, carrier disruptions, force majeure events, and handset hardware deterioration fall outside CorpSec\'s exclusive physical dominion.',
        '19.2 Equitable Reconciliation Guarantee. Provided that a Guard operates in good faith, preserves authorized permissions, maintains charged duty equipment where issued or agreed, and allows automated offline synchronization upon signal return, CorpSec shall not penalize personnel unfairly for transient telecommunications outages outside the Guard\'s reasonable control, and verified offline attendance records synchronized thereafter shall receive full operational consideration.'
      ]
    },
    {
      title: '20. Amendments, Severability, and Governing Law (Republic of Kenya)',
      paragraphs: [
        '20.1 Policy Versioning and Severability. CorpSec may periodically amend these Master Terms and Conditions to accommodate legislative updates, ODPC guidance, PSRA licensing directives, or architectural system upgrades under an incremented version reference. Where material alterations affect telemetry scope or legal obligations, Guards shall receive prominent notice and opportunity for renewed review prior to continued system utilization. Should any court or tribunal of competent jurisdiction sever or invalidate any isolated clause, all remaining stipulations shall persist in undiminished legal vitality.',
        '20.2 Exclusive Governing Law and Jurisdiction. This Agreement, together with all contractual, statutory, privacy, and telemetry rights and obligations emanating therefrom, shall be governed exclusively by, interpreted under, and enforced in accordance with the substantive Laws of the Republic of Kenya. Any unresolved operational dispute shall first traverse internal supervisory and Human Resources grievance procedures before submission to the competent courts and labour tribunals of the Republic of Kenya sitting at Nairobi.'
      ]
    },
    {
      title: '21. Final Acknowledgment Before Proceeding',
      paragraphs: [
        '21.1 Voluntary and Informed Confirmation. By tapping "I Accept" below, you formally affirm and warrant that: (i) you have read or had adequate opportunity to review and scroll through these Master Terms and Conditions in full; (ii) you unequivocally understand that the CorpSec Guard Portal captures your live GPS location every thirty (30) minutes while on duty between "Start Shift" and "End Shift", retains queued fixes locally until verified persisted by the main database, and automatically deletes locally synced records older than three (3) days; (iii) you undertake to utilize your Personal Access Link strictly for your own individual Guard account; and (iv) you freely consent to bind yourself to these covenants as a condition of accessing the System.'
      ]
    }
  ];

  function renderTermsHtml() {
    return TERMS_SECTIONS.map(function (sec) {
      var parasHtml = (sec.paragraphs || []).map(function (p) {
        return (
          '<p style="margin:0 0 10px 0; font-size:12.5px; line-height:1.72; color:#CBD5E1; text-align:justify;">' +
          p +
          '</p>'
        );
      }).join('');
      return (
        '<div style="margin-bottom:20px;">' +
        '<h4 style="margin:0 0 8px 0; font-size:13.5px; font-weight:800; color:#F8FAFC; letter-spacing:0.01em;">' +
        sec.title +
        '</h4>' +
        parasHtml +
        '</div>'
      );
    }).join('');
  }

  rootScope.CORPSEC_GUARD_TERMS = {
    version: TERMS_VERSION,
    sections: TERMS_SECTIONS,
    renderHtml: renderTermsHtml,
  };
})(typeof window !== 'undefined' ? window : self);
