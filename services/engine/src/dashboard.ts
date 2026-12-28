import { Clinic, Doctor, PriceItem } from "./db/clinic.js";
import { formatTime12h } from "./llm.js";
import { priceFor } from "./confirmation.js";
import { icons } from "./icons.js";
import { APP_NAME, APP_SLOGAN, APP_SHORT_NAME } from "./brand.js";
import { t, type SupportedLanguage } from "@ai-front-desk/contracts";

/**
 * Modern Responsive White & Yellow / Warm Amber Clinic Dashboard
 * High-end SaaS Aesthetic (Raycast / Linear / Stripe Quality)
 * Full bilingual support (Arabic Cairo & English Inter) with RTL/LTR parity.
 */
/**
 * Escape stored text before it reaches HTML. Appointment names, doctor names, clinic fields and
 * chat text all come from patients or staff; the security review (H1, 2026-12-09) showed one
 * stored name was enough to run script in the portal and steal the session cookie.
 */
function esc(value: unknown): string {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderDashboardHtml(
  clinic: Clinic,
  appointments: Array<{
    id: string;
    name: string;
    phone: string;
    start_at: string;
    end_at: string;
    status: string;
    doctor_name?: string | null;
    reason?: string | null;
    attendance_status?: string | null;
    acknowledged?: number;
    acknowledged_at?: string | null;
    checked_in_at?: string | null;
    consultation_started_at?: string | null;
    completed_at?: string | null;
    notes?: string | null;
  }>,
  allClinics: Clinic[] = [],
  lang: SupportedLanguage = "ar",
  role: "owner" | "receptionist" | "platform_admin" = "owner"
): string {
  const todayStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: clinic.tz || "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

  const tomorrowDate = new Date();
  tomorrowDate.setDate(tomorrowDate.getDate() + 1);
  const tomorrowStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: clinic.tz || "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(tomorrowDate);

  const nowWallClock = new Intl.DateTimeFormat("en-CA", {
    timeZone: clinic.tz || "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    hourCycle: "h23",
  })
    .format(new Date())
    .replace(", ", "T");

  const todayAppointments = appointments.filter((a) => a.start_at.startsWith(todayStr));
  const tomorrowAppointments = appointments.filter((a) => a.start_at.startsWith(tomorrowStr));
  const pastAppointments = appointments.filter((a) => a.start_at.slice(0, 10) < todayStr);
  const futureAppointments = appointments.filter((a) => a.start_at.slice(0, 10) > todayStr);

  // Active (non-cancelled) counts for intuitive period indicators
  const activeTodayCount = todayAppointments.filter((a) => a.status !== "cancelled").length;
  const activeTomorrowCount = tomorrowAppointments.filter((a) => a.status !== "cancelled").length;
  const activeFutureCount = futureAppointments.filter((a) => a.status !== "cancelled").length;

  // Clinic Queue & Attendance breakdown
  const arrivedTodayAppointments = todayAppointments.filter(
    (a) => a.attendance_status === "arrived"
  );
  const inConsultationToday = todayAppointments.find(
    (a) => a.attendance_status === "in_consultation"
  );
  const completedTodayCount = todayAppointments.filter(
    (a) => a.attendance_status === "completed"
  ).length;
  const noShowTodayCount = todayAppointments.filter(
    (a) => a.attendance_status === "no_show"
  ).length;

  // Next patient in line: first priority to arrived in waiting room, else next scheduled today
  const nextInLine =
    arrivedTodayAppointments.sort((x, y) => x.start_at.localeCompare(y.start_at))[0] ||
    todayAppointments
      .filter(
        (a) =>
          a.status === "confirmed" &&
          (!a.attendance_status || a.attendance_status === "scheduled") &&
          a.start_at >= nowWallClock
      )
      .sort((x, y) => x.start_at.localeCompare(y.start_at))[0];

  const confirmedTodayCount = todayAppointments.filter((a) => a.status === "confirmed").length;
  const acknowledgedTodayCount = todayAppointments.filter((a) => a.acknowledged === 1).length;

  // A booking whose service does not match the price list is counted, never priced (2026-12-11
  // round 23). This used to fall back to the first price-list entry and then to a flat 400, so the
  // dashboard showed money the clinic never set for that service.
  const revenueOf = (rows: typeof appointments) => {
    let priced = 0;
    let unpriced = 0;
    for (const a of rows.filter((x) => x.status === "confirmed" && x.attendance_status !== "no_show")) {
      const p = priceFor(a as unknown as Parameters<typeof priceFor>[0], clinic);
      if (p) priced += p.amount;
      else unpriced += 1;
    }
    return { priced, unpriced };
  };
  const todayTotals = revenueOf(todayAppointments);
  const allTotals = revenueOf(appointments);
  const todayRevenue = todayTotals.priced;
  const totalRevenue = allTotals.priced;
  const todayUnpriced = todayTotals.unpriced;
  const totalUnpriced = allTotals.unpriced;

  const isAr = lang === "ar";
  const dir = isAr ? "rtl" : "ltr";
  const clinicDisplayName = isAr ? clinic.name : (clinic.name_en || clinic.name);

  return `<!DOCTYPE html>
<html lang="${lang}" dir="${dir}" class="light">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%23F59E0B'/%3E%3Cpath d='M16 8v16M8 16h16' stroke='white' stroke-width='4' stroke-linecap='round'/%3E%3C/svg%3E">
  <title>${clinicDisplayName} | ${APP_NAME}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Cairo:wght@400;500;600;700;800;900&family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
  <script src="/tailwind.min.js"></script>
  <script src="/qrcode.min.js"></script>
  <script>
    tailwind.config = {
      darkMode: 'class',
      theme: {
        extend: {
          colors: {
            amber: {
              50: '#FFFBEB',
              100: '#FEF3C7',
              200: '#FDE68A',
              300: '#FCD34D',
              400: '#FBBF24', // Radiant Yellow
              500: '#F59E0B', // Primary Brand Gold/Amber
              600: '#D97706',
              700: '#B45309',
              800: '#92400E',
              900: '#78350F',
            },
            slate: {
              850: '#151F32',
              900: '#0F172A',
              950: '#0B0F19',
            }
          },
          fontFamily: {
            sans: ['var(--portal-font)', 'Cairo', 'Inter', 'sans-serif'],
          }
        }
      }
    }
  </script>
  <style>
    :root {
      --portal-font: ${isAr ? "'Cairo'" : "'Inter'"}, sans-serif;
    }
    html[dir="rtl"] {
      --portal-font: 'Cairo', sans-serif;
    }
    html[dir="ltr"] {
      --portal-font: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif;
    }
    * { font-family: var(--portal-font); }
    
    /* Light Mode (Default - Crisp White & Vibrant Yellow) */
    html:not(.dark) body {
      background-color: #F8FAFC;
      color: #0F172A;
      background-image: radial-gradient(at 50% 0%, rgba(245, 158, 11, 0.05) 0px, transparent 65%);
    }
    html:not(.dark) aside {
      background-color: #FFFFFF;
      border-color: #E2E8F0;
      box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.02);
    }
    html:not(.dark) .glass-card {
      background-color: #FFFFFF;
      border: 1px solid #E2E8F0;
      box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.03), 0 1px 2px -1px rgba(0, 0, 0, 0.03);
    }
    /* ---- Phone layout (<=767px): the sidebar becomes a drawer, the page takes the full width.
       A doctor opens this from a phone; a fixed 256px sidebar left 134px of content and
       covered it, which made every screen unreadable on a phone (found 2026-12-09). ---- */
    #mobile-menu-btn { display: none; }
    #sidebar-backdrop { display: none; }
    @media (max-width: 767px) {
      #app-sidebar { transform: translateX(-100%); width: 17rem; max-width: 85vw; }
      html[dir="rtl"] #app-sidebar { transform: translateX(100%); }
      #app-sidebar.sidebar-open { transform: translateX(0); box-shadow: 0 24px 48px rgba(15, 23, 42, 0.28); }
      #app-shell { margin-inline-start: 0 !important; }
      #sidebar-backdrop.show {
        display: block;
        position: fixed;
        inset: 0;
        background: rgba(15, 23, 42, 0.45);
        z-index: 25;
      }
      #mobile-menu-btn { display: inline-flex; }
      #app-shell { width: 100%; max-width: 100%; min-width: 0; overflow-x: clip; }
      #app-header {
        padding-inline: 1rem; height: auto; min-height: 4rem; padding-block: 0.75rem; gap: 0.6rem;
        flex-direction: column; align-items: stretch; flex-wrap: nowrap;
      }
      #app-header > div { width: 100%; min-width: 0; }
      #app-header > div:last-child { flex-wrap: wrap; gap: 0.5rem; }
      #app-header > div:last-child > * { flex: 0 1 auto; }
      #app-header .relative { flex: 1 1 100%; width: 100%; }
      #global-search { width: 100%; }
      main { padding: 1rem !important; }
      /* A thumb needs 40px; the desktop sizing was 24-29px. */
      main button, main input, main select, main a[href] { min-height: 40px; }
      /* Tables become stacked cards on a phone: one appointment per card, no sideways swipe,
         nothing clipped (a phone user cannot read a 6-column table squeezed into 358px). */
      .table-wrap { overflow: visible; max-width: 100%; }
      .table-wrap table { min-width: 0; width: 100%; }
      .table-wrap table, .table-wrap tbody, .table-wrap tr, .table-wrap td { display: block; width: auto; }
      .table-wrap thead { display: none; }
      .table-wrap tr.appt-row {
        border: 1px solid #E2E8F0;
        border-radius: 1rem;
        padding: 0.65rem 0.9rem;
        margin: 0.65rem;
        background: #FFFFFF;
      }
      html.dark .table-wrap tr.appt-row { border-color: #334155; background: #0F172A; }
      .table-wrap tr.appt-row td { padding: 0.3rem 0; border: 0; }
      .table-wrap tr.appt-row td:first-child { font-size: 1rem; }
      .table-wrap td[colspan] { padding: 2rem 1rem; text-align: center; }
      /* Doctor and price rows: two inputs side by side do not fit 358px. Stack them. */
      .doctor-item > div:first-child { flex-wrap: wrap; }
      .doctor-item .doc-name, .doctor-item .doc-spec { flex: 1 1 100%; min-width: 0; }
      .price-item { flex-wrap: wrap; }
      .price-item .price-srv, .price-item .price-val { flex: 1 1 100%; min-width: 0; }
    }
    html:not(.dark) .sidebar-active {
      background-color: #FEF3C7;
      color: #78350F;
      border-inline-start: 4px solid #F59E0B;
      font-weight: 800;
    }
    html:not(.dark) .sidebar-inactive {
      color: #475569;
    }
    html:not(.dark) .sidebar-inactive:hover {
      background-color: #F1F5F9;
      color: #0F172A;
    }
    html:not(.dark) input,
    html:not(.dark) select,
    html:not(.dark) textarea {
      background-color: #F8FAFC;
      border-color: #CBD5E1;
      color: #0F172A;
    }
    html:not(.dark) input::placeholder,
    html:not(.dark) textarea::placeholder {
      color: #94A3B8;
    }
    html:not(.dark) input:focus,
    html:not(.dark) select:focus,
    html:not(.dark) textarea:focus {
      background-color: #FFFFFF;
      border-color: #F59E0B;
      box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.2);
    }

    /* Dark Mode (Obsidian & Amber Gold) */
    html.dark body {
      background-color: #0B0F19;
      color: #F1F5F9;
    }
    html.dark aside {
      background-color: #0F172A;
      border-color: #1E293B;
    }
    html.dark .glass-card {
      background-color: rgba(21, 31, 50, 0.7);
      border: 1px solid rgba(51, 65, 85, 0.6);
      backdrop-filter: blur(8px);
    }
    html.dark .sidebar-active {
      background-color: rgba(245, 158, 11, 0.15);
      color: #FBBF24;
      border-inline-start: 4px solid #F59E0B;
      font-weight: 800;
    }
    html.dark .sidebar-inactive {
      color: #94A3B8;
    }
    html.dark .sidebar-inactive:hover {
      background-color: rgba(255, 255, 255, 0.04);
      color: #F1F5F9;
    }
  </style>
</head>
<body class="min-h-screen flex selection:bg-amber-400 selection:text-slate-950 antialiased font-sans transition-colors duration-150">

  <!-- ========================================================================= -->
  <!-- 1. FIXED VERTICAL SIDEBAR (260px, Logical start-0) -->
  <!-- ========================================================================= -->
  <aside id="app-sidebar" class="w-64 border-e flex flex-col justify-between fixed inset-y-0 start-0 z-30 select-none transition-colors">
    
    <!-- Top Brand & Clinic Identity -->
    <div>
      <div class="p-5 border-b border-slate-200 dark:border-slate-800">
        <!-- Brand Badge -->
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl bg-amber-50 dark:bg-amber-500/15 border border-amber-200/80 dark:border-amber-500/30 flex items-center justify-center text-amber-500 shadow-sm">
            ${icons.hagzLogo || icons.hospital}
          </div>
          <div class="overflow-hidden">
            <h1 class="text-sm font-black text-slate-900 dark:text-white truncate tracking-tight">${clinicDisplayName}</h1>
            <div class="flex items-center gap-1.5 mt-0.5">
              <span class="text-xs font-black text-amber-600 dark:text-amber-400">${isAr ? "حجز" : "HAGZ"}</span>
              <span class="text-[10px] px-1.5 py-0.2 rounded-full bg-amber-100 dark:bg-amber-950 text-amber-900 dark:text-amber-300 font-bold font-mono">HAGZ</span>
            </div>
          </div>
        </div>

        <!-- Clinic Switcher -->
        <div class="mt-4">
          <select id="clinic-selector" onchange="switchClinic(this.value)" class="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800/90 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs font-bold text-slate-800 dark:text-slate-200 focus:outline-none focus:border-amber-500 cursor-pointer transition">
            ${(allClinics.length > 0 ? allClinics : [clinic]).map((c) => `<option value="${c.id}" ${c.id === clinic.id ? "selected" : ""}>${esc(isAr ? c.name : (c.name_en || c.name))}</option>`).join("")}
          </select>
        </div>
      </div>

      <!-- Navigation Links -->
      <nav class="p-3 space-y-1">
        <button onclick="switchTab('appointments')" id="nav-btn-appointments" class="sidebar-active w-full px-3.5 py-2.5 rounded-xl text-xs font-bold transition flex items-center gap-3">
          ${icons.calendar}
          <span>${isAr ? "جدول المواعيد" : "Appointments"}</span>
        </button>

        <button onclick="switchTab('inbox')" id="nav-btn-inbox" class="sidebar-inactive w-full px-3.5 py-2.5 rounded-xl text-xs font-bold transition flex items-center gap-3">
          ${icons.chat}
          <span>${isAr ? "محادثات واتساب" : "WhatsApp Chats"}</span>
          <span id="nav-inbox-badge" class="hidden ms-auto px-2 py-0.5 rounded-full text-[10px] font-black bg-rose-600 text-white animate-pulse shadow-sm">0</span>
        </button>

        <button onclick="switchTab('doctors')" id="nav-btn-doctors" class="sidebar-inactive w-full px-3.5 py-2.5 rounded-xl text-xs font-bold transition flex items-center gap-3">
          ${icons.stethoscope}
          <span>${isAr ? "بيانات العيادة والأطباء" : "Clinic & Doctors"}</span>
        </button>

        <button onclick="switchTab('knowledge')" id="nav-btn-knowledge" class="sidebar-inactive w-full px-3.5 py-2.5 rounded-xl text-xs font-bold transition flex items-center gap-3">
          ${icons.book}
          <span>${isAr ? "الأسئلة الشائعة" : "FAQ & Knowledge Base"}</span>
        </button>

        <button onclick="switchTab('channels')" id="nav-btn-channels" class="sidebar-inactive w-full px-3.5 py-2.5 rounded-xl text-xs font-bold transition flex items-center gap-3">
          ${icons.phone}
          <span>${isAr ? "ربط واتساب" : "WhatsApp Connection"}</span>
        </button>

        <button onclick="switchTab('analytics')" id="nav-btn-analytics" class="sidebar-inactive w-full px-3.5 py-2.5 rounded-xl text-xs font-bold transition flex items-center gap-3">
          ${icons.dashboard}
          <span>${isAr ? "الإحصائيات والتقارير" : "Analytics & Reports"}</span>
        </button>
      </nav>
    </div>

    <!-- Bottom Sidebar Footer (User & Controls) -->
    <div class="p-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
      <!-- Theme Toggle Button -->
      <div class="flex items-center justify-between px-2 text-xs text-slate-500 dark:text-slate-400">
        <span class="font-medium">${isAr ? "المظهر" : "Theme"}</span>
        <button onclick="toggleTheme()" class="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 transition shadow-sm" title="${isAr ? "تبديل الوضع الفاتح / الليلي" : "Toggle Light / Dark mode"}">
          <span id="theme-icon-sun" class="hidden">${icons.sun}</span>
          <span id="theme-icon-moon">${icons.moon}</span>
        </button>
      </div>

      <!-- User Profile & Logout -->
      <div class="flex items-center justify-between p-2.5 rounded-2xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700/60 text-xs">
        <div class="flex items-center gap-2 truncate">
          <div class="text-amber-600 dark:text-amber-400">${icons.user}</div>
          <span id="user-email-display" class="font-mono text-slate-700 dark:text-slate-300 truncate font-medium">admin@clinic.com</span>
        </div>
        <button onclick="handleLogout()" class="p-1.5 text-slate-400 hover:text-rose-600 transition" title="${isAr ? "تسجيل الخروج" : "Log out"}">
          ${icons.logout}
        </button>
      </div>
    </div>
  </aside>

  <!-- ========================================================================= -->
  <!-- 2. MAIN CONTENT AREA (Offset by Sidebar Width: Logical ms-64) -->
  <!-- ========================================================================= -->
  <div id="sidebar-backdrop" onclick="closeSidebar()"></div>

  <div id="app-shell" class="flex-1 ms-64 flex flex-col min-h-screen">
    
    <!-- Top Header Bar -->
    <header id="app-header" class="h-16 px-8 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between bg-white/80 dark:bg-slate-900/80 backdrop-blur-md sticky top-0 z-20 transition-colors">
      <div class="flex items-center gap-2.5 min-w-0">
        <button id="mobile-menu-btn" onclick="toggleSidebar()" aria-label="${isAr ? "القائمة" : "Menu"}" class="p-2 -ms-1 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-800 shadow-sm">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h16"/></svg>
        </button>
        <div class="min-w-0">
          <h2 id="page-title" class="text-base font-black text-slate-900 dark:text-white truncate" data-i18n="portal.appointments.title">${isAr ? "جدول المواعيد" : "Appointments Schedule"}</h2>
          <p id="page-subtitle" class="text-[11px] text-slate-500 dark:text-slate-400 font-medium truncate">${isAr ? "إدارة ومتابعة المواعيد وحضور المرضى اليومية" : "Manage daily patient appointments & attendance"}</p>
        </div>
      </div>

      <div class="relative flex items-center gap-2.5">
        <div class="relative">
          <input id="global-search" type="search" oninput="runSearch(this.value)" placeholder="${isAr ? "ابحث باسم المريض أو الرقم" : "Search patient name or phone"}" class="w-56 px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs text-slate-700 dark:text-slate-200 focus:outline-none focus:border-amber-500">
          <div id="search-results" class="hidden absolute end-0 mt-2 w-96 max-h-96 overflow-y-auto rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-xl z-30 p-2 text-xs"></div>
        </div>
        <button id="notif-bell" onclick="toggleNotifPanel()" class="relative p-2 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 rounded-xl transition shadow-sm" title="${isAr ? "التنبيهات" : "Notifications"}">
          ${icons.bell}
          <span id="notif-count" class="hidden absolute -top-1.5 -end-1.5 min-w-[18px] h-[18px] px-1 rounded-full bg-rose-600 text-white text-[10px] font-black flex items-center justify-center">0</span>
        </button>

        <!-- Bilingual Language Switcher -->
        <button id="lang-switch-btn" onclick="togglePortalLanguage()" class="px-3.5 py-2 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold transition flex items-center gap-1.5 shadow-sm cursor-pointer hover:scale-105 active:scale-95" title="${isAr ? "Switch to English" : "التحويل إلى العربية"}">
          <span class="text-sm">🌐</span>
          <span id="lang-switch-label" class="font-bold">${isAr ? "English" : "العربية"}</span>
        </button>

        <button onclick="openManualBookingModal()" class="px-4 py-2 bg-amber-400 hover:bg-amber-500 text-slate-950 rounded-xl text-xs font-black transition flex items-center gap-1.5 shadow-md shadow-amber-400/20 hover:scale-[1.01] active:scale-[0.99] cursor-pointer">
          ${icons.plus}
          <span data-i18n="portal.appointments.newAppointment">${isAr ? "حجز موعد يدوي" : "Manual Booking"}</span>
        </button>

        <a href="/api/portal/appointments/export.csv?clinic_id=${clinic.id}" class="px-3.5 py-2 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold transition flex items-center gap-1.5 shadow-sm">
          ${icons.download}
          <span data-i18n="portal.appointments.export">${isAr ? "تصدير Excel" : "Export Excel"}</span>
        </a>

        <button onclick="location.reload()" class="p-2 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 rounded-xl text-xs transition shadow-sm" title="${isAr ? "تحديث" : "Refresh"}">
          ${icons.refresh}
        </button>
      </div>
    </header>

    <!-- Urgent Human Intervention Banner -->
    <div id="urgent-escalation-banner" class="hidden mx-8 mt-5 p-4 rounded-2xl bg-gradient-to-r from-rose-500/15 via-amber-500/10 to-rose-500/15 border-2 border-rose-500/50 text-slate-900 dark:text-white flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 shadow-lg shadow-rose-500/10 transition-all">
      <div class="flex items-center gap-3.5">
        <div class="w-10 h-10 rounded-xl bg-rose-600 text-white flex items-center justify-center text-xl shrink-0 animate-bounce shadow-md">
          🚨
        </div>
        <div>
          <div class="text-sm font-black text-rose-700 dark:text-rose-400 flex items-center gap-2">
            <span>${isAr ? "تنبيه فوري: طلب تدخل بشري عاجل!" : "Urgent Alert: Human Staff Takeover Needed!"}</span>
            <span id="urgent-escalation-count" class="px-2 py-0.5 rounded-full text-[10px] bg-rose-600 text-white font-mono">1</span>
          </div>
          <div class="text-xs text-slate-600 dark:text-slate-300 font-medium mt-0.5" id="urgent-escalation-msg">
            ${isAr ? "يوجد مريض يطلب التحدث مع موظف العيادة الآن وتم إيقاف الرد الآلي في انتظارك." : "A patient has requested to speak with a human agent. Bot paused."}
          </div>
        </div>
      </div>
      <button onclick="goToUrgentEscalationChat()" class="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white font-black text-xs rounded-xl shadow-md transition flex items-center gap-1.5 cursor-pointer shrink-0 hover:scale-105 active:scale-95">
        <span>${isAr ? "الانتقال للمحادثة والرد فوراً" : "Open Chat & Reply Now"}</span>
        <span>←</span>
      </button>
    </div>

    <!-- Turns the engine could not serve (2026-12-10). A message lost to a locked database has no
         row anywhere else, so this is the only place staff and the owner can see it. -->
    <div id="skipped-turns-banner" class="hidden mx-8 mt-5 p-4 rounded-2xl bg-amber-500/10 border-2 border-amber-500/50 text-slate-900 dark:text-white flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
      <div class="flex items-center gap-3.5">
        <div class="w-10 h-10 rounded-xl bg-amber-500 text-slate-950 flex items-center justify-center text-xl shrink-0">⚠️</div>
        <div>
          <div class="text-sm font-black text-amber-700 dark:text-amber-300 flex items-center gap-2">
            <span>${isAr ? "رسائل لم يرد عليها البوت" : "Messages the bot could not answer"}</span>
            <span id="skipped-turns-count" class="px-2 py-0.5 rounded-full text-[10px] bg-amber-500 text-slate-950 font-mono">0</span>
          </div>
          <div class="text-xs text-slate-600 dark:text-slate-300 font-medium mt-0.5" id="skipped-turns-msg"></div>
        </div>
      </div>
      <button onclick="document.getElementById('skipped-turns-banner').classList.add('hidden')" class="px-3 py-1.5 bg-amber-500 hover:bg-amber-600 text-slate-950 font-black text-xs rounded-xl shrink-0">
        ${isAr ? "إخفاء" : "Hide"}
      </button>
    </div>

    <!-- Main Viewport -->
    <main class="p-8 space-y-6 max-w-7xl w-full">

      <!-- Notifications panel: bookings, and patient messages nobody answered -->
      <div id="notif-panel" class="hidden mx-8 mt-5 rounded-3xl glass-card p-5 space-y-3">
        <div class="flex items-center justify-between gap-3">
          <div>
            <h3 class="text-sm font-black text-slate-900 dark:text-white">${isAr ? "التنبيهات" : "Notifications"}</h3>
            <p class="text-[11px] text-slate-500 dark:text-slate-400">${isAr ? "كل حجز جديد وكل رسالة لم يرد عليها البوت" : "Every new booking and every message the bot did not answer"}</p>
          </div>
          <div class="flex items-center gap-2">
            <button onclick="markAllNotificationsSeen()" class="px-3 py-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-white text-xs font-black">${isAr ? "تم الاطلاع على الكل" : "Mark all as seen"}</button>
            <button onclick="toggleNotifPanel()" class="px-3 py-1.5 rounded-xl bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-bold">${isAr ? "إغلاق" : "Close"}</button>
          </div>
        </div>
        <div id="notif-list" class="space-y-2 text-xs">${isAr ? "جاري التحميل..." : "Loading..."}</div>
      </div>

      <!-- First-run setup checklist: visible until the clinic is actually ready -->
      <div id="setup-checklist" class="hidden mx-8 mt-5 rounded-3xl glass-card p-5 space-y-3">
        <div class="flex items-center justify-between gap-3">
          <div>
            <h3 class="text-sm font-black text-slate-900 dark:text-white">${isAr ? "خطوات تشغيل العيادة" : "Get the clinic ready"}</h3>
            <p class="text-[11px] text-slate-500 dark:text-slate-400">${isAr ? "المساعد الذكي بيجاوب أحسن كل ما الخطوات دي تكتمل" : "The assistant answers better as these steps are completed"}</p>
          </div>
          <span id="setup-progress" class="px-2.5 py-1 rounded-full bg-amber-100 text-amber-900 dark:bg-amber-500/15 dark:text-amber-300 text-xs font-black font-mono">0/7</span>
        </div>
        <div id="setup-steps" class="grid grid-cols-1 md:grid-cols-2 gap-2 text-xs"></div>
      </div>

      <!-- KPI Stats Cards (4 Grid Items) -->
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <!-- Card 1 -->
        <div class="p-5 rounded-3xl glass-card space-y-2">
          <div class="flex items-center justify-between text-xs font-bold text-slate-500 dark:text-slate-400">
            <span>${isAr ? "مواعيد اليوم" : "Today's Appointments"}</span>
            <div class="w-8 h-8 rounded-xl bg-amber-50 dark:bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-200/60 dark:border-amber-500/30 flex items-center justify-center">
              ${icons.calendar}
            </div>
          </div>
          <div class="text-3xl font-black text-slate-900 dark:text-white font-mono">${todayAppointments.length}</div>
          <div class="text-[11px] text-slate-500 dark:text-slate-400 font-medium">${appointments.length} ${isAr ? "إجمالي الحجوزات المسجلة" : "Total Bookings Recorded"}</div>
        </div>

        <!-- Card 2 -->
        <div class="p-5 rounded-3xl glass-card space-y-2">
          <div class="flex items-center justify-between text-xs font-bold text-emerald-700 dark:text-emerald-400">
            <span>${isAr ? "المؤكدة والحاضرين اليوم" : "Confirmed & Arrived Today"}</span>
            <div class="w-8 h-8 rounded-xl bg-emerald-50 dark:bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-200/60 dark:border-emerald-500/30 flex items-center justify-center">
              ${icons.checkCircle}
            </div>
          </div>
          <div class="text-3xl font-black text-emerald-700 dark:text-emerald-400 font-mono">${confirmedTodayCount}</div>
          <div class="text-[11px] text-emerald-600/80 font-medium">${acknowledgedTodayCount} ${isAr ? "تأكيد حضور آلي اليوم" : "Auto-confirmed attendance today"}</div>
        </div>

        <!-- Card 3 -->
        <div class="p-5 rounded-3xl glass-card space-y-2">
          <div class="flex items-center justify-between text-xs font-bold text-slate-500 dark:text-slate-400">
            <span>${isAr ? "إيرادات اليوم المتوقعة" : "Expected Today's Revenue"}</span>
            <div class="w-8 h-8 rounded-xl bg-amber-50 dark:bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-200/60 dark:border-amber-500/30 flex items-center justify-center">
              ${icons.banknote}
            </div>
          </div>
          <div class="text-3xl font-black text-slate-900 dark:text-white font-mono">${todayRevenue.toLocaleString()} <span class="text-xs font-normal">${isAr ? "ج.م" : "EGP"}</span></div>
          <div class="text-[11px] text-slate-500 dark:text-slate-400 font-medium">${totalRevenue.toLocaleString()} ${isAr ? "ج.م إجمالي السجل" : "EGP Total Record"}</div>
          ${totalUnpriced > 0 ? `<div class="text-[11px] font-medium text-amber-600 dark:text-amber-400">${isAr ? `${totalUnpriced} حجز من غير سعر متسجل` : `${totalUnpriced} booking(s) with no price set`}</div>` : ""}
        </div>

        <!-- Card 4 -->
        <div class="p-5 rounded-3xl glass-card space-y-2">
          <div class="flex items-center justify-between text-xs font-bold text-slate-500 dark:text-slate-400">
            <span>${isAr ? "ردود البوت (٢٤ ساعة)" : "Bot replies (24h)"}</span>
            <div class="w-8 h-8 rounded-xl bg-amber-50 dark:bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-200/60 dark:border-amber-500/30 flex items-center justify-center">
              ${icons.bot}
            </div>
          </div>
          <div class="text-3xl font-black text-slate-900 dark:text-white font-mono" id="kpi-bot-replies">—</div>
          <div class="text-[11px] text-slate-500 dark:text-slate-400 font-medium" id="kpi-skipped">${isAr ? "جاري الحساب..." : "Counting..."}</div>
        </div>
      </div>

      <!-- ========================================================================= -->
      <!-- TAB 1: APPOINTMENTS TABLE & LIVE CLINIC QUEUE -->
      <!-- ========================================================================= -->
      <section id="tab-content-appointments" class="space-y-5">

        <!-- Live Clinic Queue Banner ("شريط دور العيادة المباشر") -->
        <div class="p-5 rounded-3xl glass-card border border-amber-300/80 dark:border-amber-500/30 bg-gradient-to-r from-amber-500/10 via-amber-100/30 to-amber-500/5 dark:from-slate-900/90 dark:via-slate-850 dark:to-slate-900/90 flex flex-wrap items-center justify-between gap-4 shadow-sm">
          <div class="flex items-center gap-6 flex-wrap">
            ${Number(clinic.queue_mode ?? 0) === 1 ? `
            <!-- Queue mode (2026-12-21): tickets in number order, with call-next and advance -->
            <div class="w-full rounded-2xl border border-amber-300/70 dark:border-amber-500/40 bg-amber-50/60 dark:bg-amber-500/10 p-3">
              <div class="flex items-center justify-between gap-2 mb-2">
                <div class="text-xs font-black text-slate-900 dark:text-white">${isAr ? "الطابور النهاردة" : "Today's queue"} <span id="queue-avg" class="font-normal text-slate-500"></span></div>
                <div class="flex gap-2">
                  <button onclick="queueCallNext()" class="px-3 py-1.5 bg-amber-400 hover:bg-amber-500 text-slate-950 rounded-xl text-[11px] font-black">${isAr ? "نادي اللي بعده" : "Call next"}</button>
                  <button onclick="queueClose()" class="px-3 py-1.5 bg-slate-200 dark:bg-slate-800 text-slate-800 dark:text-slate-200 rounded-xl text-[11px] font-bold">${isAr ? "إغلاق الطابور" : "Close queue"}</button>
                </div>
              </div>
              <div id="queue-list" class="text-xs text-slate-700 dark:text-slate-300">${isAr ? "جاري التحميل..." : "Loading..."}</div>
            </div>
            ` : ""}
            <!-- Doctor Current Patient -->
            <div class="flex items-center gap-3">
              <div class="w-12 h-12 rounded-2xl flex items-center justify-center ${inConsultationToday ? "bg-amber-400 text-slate-950 shadow-md shadow-amber-400/30 animate-pulse" : "bg-slate-100 dark:bg-slate-800 text-slate-400"}">
                ${icons.user}
              </div>
              <div>
                <div class="flex items-center gap-2">
                  <span class="text-[11px] font-bold text-slate-500 dark:text-slate-400">${isAr ? "مع الطبيب الآن:" : "With Doctor Now:"}</span>
                  ${
                    inConsultationToday
                      ? `
                    <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-black bg-amber-400 text-slate-950">
                      <span class="w-1.5 h-1.5 rounded-full bg-slate-950 animate-ping"></span>
                      ${isAr ? "جاري الكشف" : "In Consultation"}
                    </span>
                  `
                      : `
                    <span class="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">${isAr ? "العيادة جاهزة لاستقبال مريض" : "Clinic ready for patient"}</span>
                  `
                  }
                </div>
                <div class="text-sm font-black text-slate-900 dark:text-white mt-0.5 font-mono">
                  ${inConsultationToday ? `${inConsultationToday.name} (${formatTime12h(inConsultationToday.start_at, lang)})` : (isAr ? "شاغرة حالياً" : "Currently Vacant")}
                </div>
              </div>
            </div>

            <!-- Vertical Separator -->
            <div class="hidden lg:block w-px h-10 bg-slate-200 dark:bg-slate-800"></div>

            <!-- Next Patient in Queue -->
            <div class="flex items-center gap-3">
              <div class="w-10 h-10 rounded-xl bg-emerald-50 dark:bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-200/70 dark:border-emerald-500/30 flex items-center justify-center">
                ${icons.checkCircle}
              </div>
              <div>
                <div class="text-[11px] font-bold text-slate-500 dark:text-slate-400">${isAr ? "المريض التالي بالدور:" : "Next in Queue:"}</div>
                <div class="text-xs font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                  ${
                    nextInLine
                      ? `
                    <span class="text-emerald-700 dark:text-emerald-400 font-black">${nextInLine.name}</span>
                    <span class="font-mono text-slate-500 font-normal">(${formatTime12h(nextInLine.start_at, lang)})</span>
                    <span class="text-[10px] px-2 py-0.5 rounded-md font-bold ${nextInLine.attendance_status === "arrived" ? "bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300" : "bg-amber-100 dark:bg-amber-950 text-amber-900 dark:text-amber-300"}">
                      ${nextInLine.attendance_status === "arrived" ? (isAr ? "حاضر بالصالة ⏳" : "In Waiting Room ⏳") : (isAr ? "مجدول 📅" : "Scheduled 📅")}
                    </span>
                  `
                      : (isAr ? "لا يوجد مرضى بالانتظار" : "No patients waiting")
                  }
                </div>
              </div>
            </div>
          </div>

          <!-- Quick Queue Actions -->
          <div class="flex items-center gap-2">
            ${
              inConsultationToday
                ? `
              <button data-act="attendance" data-id="${esc(inConsultationToday.id)}" data-value="completed" class="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-black transition flex items-center gap-1.5 shadow-sm">
                <span>✓✓</span>
                <span>${isAr ? "إنهاء الكشف الحالي" : "Complete Current Consult"}</span>
              </button>
            `
                : ""
            }
            <button onclick="callNextPatient()" class="px-4 py-2 bg-amber-400 hover:bg-amber-500 text-slate-950 rounded-xl text-xs font-black transition flex items-center gap-1.5 shadow-md shadow-amber-400/25">
              <span>🔔</span>
              <span>${isAr ? "دخول المريض التالي" : "Call Next Patient"}</span>
            </button>
          </div>
        </div>

        <!-- 1. Quick Period Segmented Filter & Calendar Picker -->
        <div class="p-3.5 rounded-2xl glass-card flex flex-wrap items-center justify-between gap-3">
          <div class="flex flex-wrap items-center gap-1.5 p-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/70 rounded-2xl">
            <button id="date-btn-today" onclick="setDateFilter('today')" class="px-3.5 py-1.5 rounded-xl text-xs font-bold transition bg-amber-400 text-slate-950 shadow-sm flex items-center gap-1.5">
              <span>${isAr ? "مواعيد اليوم" : "Today's Appointments"}</span>
              <span class="px-1.5 py-0.5 rounded-full text-[10px] bg-amber-500/40 text-slate-950 font-mono font-bold">${todayAppointments.length}</span>
            </button>
            <button id="date-btn-waiting" onclick="setDateFilter('waiting')" class="px-3.5 py-1.5 rounded-xl text-xs font-bold transition text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 flex items-center gap-1.5">
              <span>${isAr ? "في الانتظار حالياً" : "Waiting Room"}</span>
              <span class="px-1.5 py-0.5 rounded-full text-[10px] bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 font-mono font-bold">${arrivedTodayAppointments.length}</span>
            </button>
            <button id="date-btn-tomorrow" onclick="setDateFilter('tomorrow')" class="px-3.5 py-1.5 rounded-xl text-xs font-bold transition text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 flex items-center gap-1.5">
              <span>${isAr ? "غداً" : "Tomorrow"}</span>
              <span class="px-1.5 py-0.5 rounded-full text-[10px] bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-400 font-mono font-bold">${activeTomorrowCount}</span>
            </button>
            <button id="date-btn-upcoming" onclick="setDateFilter('upcoming')" class="px-3.5 py-1.5 rounded-xl text-xs font-bold transition text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 flex items-center gap-1.5">
              <span>${isAr ? "المواعيد القادمة" : "Upcoming"}</span>
              <span class="px-1.5 py-0.5 rounded-full text-[10px] bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-400 font-mono font-bold">${activeFutureCount}</span>
            </button>
            <button id="date-btn-past" onclick="setDateFilter('past')" class="px-3.5 py-1.5 rounded-xl text-xs font-bold transition text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 flex items-center gap-1.5">
              <span>${isAr ? "السابقة والأرشيف" : "Past & Archive"}</span>
              <span class="px-1.5 py-0.5 rounded-full text-[10px] bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-400 font-mono font-bold">${pastAppointments.length}</span>
            </button>
            <button id="date-btn-all" onclick="setDateFilter('all')" class="px-3.5 py-1.5 rounded-xl text-xs font-bold transition text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 flex items-center gap-1.5">
              <span>${isAr ? "كل الحجوزات" : "All Bookings"}</span>
              <span class="px-1.5 py-0.5 rounded-full text-[10px] bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-400 font-mono font-bold">${appointments.length}</span>
            </button>
          </div>

          <div class="flex items-center gap-2">
            <span class="text-xs text-slate-500 dark:text-slate-400 font-medium">${isAr ? "تاريخ محدد:" : "Specific Date:"}</span>
            <input type="date" id="custom-date-picker" onchange="setDateFilter('custom', this.value)" value="${todayStr}" class="px-3 py-1.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-900 dark:text-slate-200 focus:outline-none focus:border-amber-500 font-mono">
          </div>
        </div>

        <!-- 2. Search & Doctor / Status Filters -->
        <div class="p-4 rounded-2xl glass-card flex flex-wrap items-center justify-between gap-3">
          <div class="flex flex-wrap items-center gap-2.5 flex-1 min-w-[280px]">
            <div class="relative flex-1 max-w-sm">
              <div class="absolute inset-y-0 end-0 pe-3.5 flex items-center pointer-events-none text-slate-400">
                ${icons.search}
              </div>
              <input type="text" id="appointment-search" oninput="filterAppointments()" placeholder="${isAr ? "ابحث بالاسم أو رقم الهاتف..." : "Search by name or phone..."}" class="w-full pe-10 ps-4 py-2 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500">
            </div>

            <select id="doctor-filter" onchange="filterAppointments()" class="px-3 py-2 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-700 dark:text-slate-300 focus:outline-none focus:border-amber-500 cursor-pointer">
              <option value="">${isAr ? "جميع الأطباء" : "All Doctors"}</option>
              ${clinic.doctors.map((d) => `<option value="${esc(d.name)}">${esc(isAr ? d.name : d.name)}</option>`).join("")}
            </select>

            <select id="status-filter" onchange="filterAppointments()" class="px-3 py-2 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-700 dark:text-slate-300 focus:outline-none focus:border-amber-500 cursor-pointer">
              <option value="">${isAr ? "جميع الحالات" : "All Statuses"}</option>
              <option value="arrived">${isAr ? "الحاضرين في صالة الانتظار" : "In Waiting Room"}</option>
              <option value="in_consultation">${isAr ? "مع الطبيب الآن" : "With Doctor Now"}</option>
              <option value="completed">${isAr ? "اكتمل الكشف" : "Consultation Completed"}</option>
              <option value="past_due">${isAr ? "فات الموعد / لم يحضر بعد" : "Past Due / Pending"}</option>
              <option value="no_show">${isAr ? "لم يحضر (غائب)" : "No-Show"}</option>
              <option value="confirmed">${isAr ? "المؤكدة / المجدولة" : "Confirmed / Scheduled"}</option>
              <option value="cancelled">${isAr ? "الملغاة" : "Cancelled"}</option>
            </select>
          </div>

          <div id="active-filter-label" class="text-xs text-amber-700 dark:text-amber-400 font-bold">
            ${isAr ? "يعرض: مواعيد اليوم" : "Showing: Today's Appointments"}
          </div>
        </div>

        <!-- Appointments Table -->
        <div class="rounded-3xl glass-card overflow-hidden">
          <div class="table-wrap"><table class="w-full text-start text-xs">
            <thead>
              <tr class="border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 font-bold bg-slate-50/80 dark:bg-slate-950/40">
                <th class="py-3.5 px-5" data-i18n="portal.appointments.dateTime">${isAr ? "التاريخ والوقت" : "Date & Time"}</th>
                <th class="py-3.5 px-5" data-i18n="portal.appointments.patient">${isAr ? "اسم المريض" : "Patient Name"}</th>
                <th class="py-3.5 px-5" data-i18n="portal.appointments.phone">${isAr ? "الهاتف" : "Phone"}</th>
                <th class="py-3.5 px-5" data-i18n="portal.appointments.doctor">${isAr ? "الطبيب والتخصص" : "Doctor & Specialty"}</th>
                <th class="py-3.5 px-5" data-i18n="portal.appointments.status">${isAr ? "حالة الحضور والكشف" : "Attendance Status"}</th>
                <th class="py-3.5 px-5" data-i18n="portal.appointments.actions">${isAr ? "الإجراءات السريعة للأدمن" : "Actions"}</th>
              </tr>
            </thead>
            <tbody id="appointments-body" class="divide-y divide-slate-100 dark:divide-slate-800/60">
              ${
                appointments.length === 0
                  ? `
                <tr><td colspan="6" class="text-center py-12 text-slate-400">${isAr ? "لا توجد مواعيد مسجلة حتى الآن" : "No appointments recorded yet"}</td></tr>
              `
                  : appointments
                      .map((a) => {
                        const aDate = a.start_at.slice(0, 10);
                        const isToday = aDate === todayStr;
                        const isTomorrow = aDate === tomorrowStr;
                        const isPastSlot = a.start_at < nowWallClock;
                        const isFutureSlot = a.start_at > nowWallClock;
                        const isCancelled = a.status === "cancelled";
                        const cleanPhone = (a.phone || "").replace(/@(s\.whatsapp\.net|c\.us)$/, "");

                        // Strict Logical Attendance Status:
                        // A future appointment CANNOT be "no-show" because its time has not arrived yet!
                        let attStatus = a.attendance_status || (isCancelled ? "cancelled" : "scheduled");
                        if (isFutureSlot && attStatus === "no_show") {
                          attStatus = "scheduled";
                        }

                        // Determine precise UI category for filtering
                        let uiCategory = isCancelled ? "cancelled" : attStatus;
                        if (!isCancelled && isPastSlot && attStatus === "scheduled") {
                          uiCategory = "past_due";
                        }

                        // Render rich visual badge based on strict clinic timeline logic
                        let statusBadgeHtml = "";
                        if (isCancelled) {
                          statusBadgeHtml = `<span class="px-2.5 py-1 rounded-full text-[11px] font-bold bg-rose-50 dark:bg-rose-950 text-rose-800 dark:text-rose-300 border border-rose-200 dark:border-rose-800">${isAr ? "ملغي" : "Cancelled"}</span>`;
                        } else if (attStatus === "in_consultation") {
                          statusBadgeHtml = `
                    <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-black bg-amber-400 text-slate-950 shadow-sm shadow-amber-400/20">
                      <span class="w-2 h-2 rounded-full bg-slate-950 animate-ping"></span>
                      ${isAr ? "مع الطبيب الآن" : "With Doctor Now"}
                    </span>`;
                        } else if (attStatus === "arrived") {
                          statusBadgeHtml = `
                    <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold bg-emerald-100 dark:bg-emerald-950 text-emerald-900 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-700">
                      <span>✓</span>
                      ${isAr ? "حاضر بالانتظار" : "In Waiting Room"}
                    </span>`;
                        } else if (attStatus === "completed") {
                          statusBadgeHtml = `
                    <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                      <span>✓✓</span>
                      ${isAr ? "اكتمل الكشف" : "Completed"}
                    </span>`;
                        } else if (isPastSlot) {
                          // Slot time has passed and patient did not check in
                          statusBadgeHtml = `
                    <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold bg-rose-50 dark:bg-rose-950 text-rose-800 dark:text-rose-300 border border-rose-200 dark:border-rose-800">
                      <span>⚠️</span>
                      ${isAr ? "لم يحضر (فات الموعد)" : "No-Show (Past Due)"}
                    </span>`;
                        } else {
                          // Slot is in the future (Today upcoming, Tomorrow, or Future)
                          statusBadgeHtml = `
                    <span class="px-2.5 py-1 rounded-full text-[11px] font-bold bg-amber-50 dark:bg-slate-800 text-amber-900 dark:text-amber-300 border border-amber-200 dark:border-slate-700">
                      ${a.acknowledged ? (isAr ? "مؤكد آلياً 🌟" : "Auto-Confirmed 🌟") : (isTomorrow ? (isAr ? "مجدول (غداً)" : "Scheduled (Tomorrow)") : (isAr ? "مجدول (قادم)" : "Scheduled"))}
                    </span>`;
                        }

                        return `
                <tr class="appt-row hover:bg-amber-50/50 dark:hover:bg-slate-800/40 transition" data-date="${aDate}" data-doctor="${esc(a.doctor_name || "")}" data-status="${uiCategory}" data-att-status="${attStatus}" data-search="${esc(a.name)} ${esc(cleanPhone)}">
                  <td class="py-3.5 px-5">
                    <div class="font-mono text-amber-600 dark:text-amber-400 font-bold">${formatTime12h(a.start_at, lang)}</div>
                    <div class="text-[11px] text-slate-500 dark:text-slate-400 font-mono mt-0.5">
                      ${isToday ? (isAr ? "اليوم" : "Today") : isTomorrow ? (isAr ? "غداً" : "Tomorrow") : aDate}
                    </div>
                  </td>
                  <td class="py-3.5 px-5 font-bold text-slate-900 dark:text-white">${esc(a.name)}</td>
                  <td class="py-3.5 px-5 font-mono text-slate-600 dark:text-slate-400" dir="ltr">${esc(cleanPhone)}</td>
                  <td class="py-3.5 px-5 text-slate-700 dark:text-slate-300 font-medium">${esc(a.doctor_name || clinic.doctors?.[0]?.name || (isAr ? "د. الكشف العام" : "General Examination"))}</td>
                  <td class="py-3.5 px-5">
                    ${statusBadgeHtml}
                  </td>
                  <td class="py-3.5 px-5">
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <button data-act="patient" data-phone="${esc(cleanPhone)}" class="px-2 py-1 rounded-lg text-[11px] font-medium text-slate-500 hover:text-amber-700 hover:bg-amber-50 transition border border-slate-200" title="${isAr ? "ملف المريض وكل حجوزاته" : "Patient record and all bookings"}">
                        ${isAr ? "ملف المريض" : "Patient record"}
                      </button>
                      ${
                        isCancelled
                          ? `
                        <button data-act="appt-status" data-id="${esc(a.id)}" data-value="confirmed" class="px-2.5 py-1 rounded-lg text-[11px] font-medium text-slate-500 hover:text-amber-700 hover:bg-amber-50 transition border border-slate-200" title="${isAr ? "إعادة تفعيل الموعد" : "Re-activate appointment"}">
                          ${isAr ? "إعادة تفعيل" : "Reactivate"}
                        </button>
                      `
                          : attStatus === "completed"
                          ? `
                        <span class="text-[11px] text-slate-400 font-medium">${isAr ? "منتهي" : "Finished"}</span>
                      `
                          : `
                        ${
                          isToday && attStatus !== "arrived" && attStatus !== "in_consultation"
                            ? `
                          <button data-act="attendance" data-id="${esc(a.id)}" data-value="arrived" class="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-300 transition flex items-center gap-1 shadow-sm" title="${isAr ? "تسجيل وصول المريض إلى العيادة" : "Record patient arrival"}">
                            <span>✓</span>
                            <span>${isAr ? "تسجيل حضور" : "Check In"}</span>
                          </button>
                        `
                            : ""
                        }

                        ${
                          attStatus === "arrived"
                            ? `
                          <button data-act="attendance" data-id="${esc(a.id)}" data-value="in_consultation" class="px-2.5 py-1 rounded-lg text-[11px] font-black bg-amber-400 hover:bg-amber-500 text-slate-950 transition flex items-center gap-1 shadow-sm" title="${isAr ? "دخول المريض للعيادة مع الطبيب" : "Patient enters consultation"}">
                            <span>🩺</span>
                            <span>${isAr ? "دخول للطبيب" : "Start Consult"}</span>
                          </button>
                        `
                            : ""
                        }

                        ${
                          attStatus === "in_consultation"
                            ? `
                          <button data-act="attendance" data-id="${esc(a.id)}" data-value="completed" class="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-emerald-600 hover:bg-emerald-700 text-white transition flex items-center gap-1 shadow-sm" title="${isAr ? "انتهاء الكشف ومغادرة المريض" : "Finish consultation"}">
                            <span>✓✓</span>
                            <span>${isAr ? "إنهاء الكشف" : "Complete"}</span>
                          </button>
                        `
                            : ""
                        }

                        ${
                          isPastSlot && attStatus !== "no_show" && attStatus !== "in_consultation"
                            ? `
                          <button data-act="attendance" data-id="${esc(a.id)}" data-value="no_show" class="px-2 py-1 rounded-lg text-[11px] font-medium text-slate-500 hover:text-rose-600 hover:bg-rose-50 transition" title="${isAr ? "تسجيل عدم الحضور" : "Mark as no-show"}">
                            ${isAr ? "لم يحضر" : "No-Show"}
                          </button>
                        `
                            : ""
                        }

                        <button data-act="reschedule" data-id="${esc(a.id)}" data-value="${esc(a.start_at)}" class="px-2 py-1 rounded-lg text-[11px] font-medium text-slate-500 hover:text-amber-700 hover:bg-amber-50 transition border border-slate-200" title="${isAr ? "تأجيل الموعد لوقت تاني" : "Move the appointment"}">
                          ${isAr ? "تأجيل" : "Reschedule"}
                        </button>

                        <button data-act="appt-status" data-id="${esc(a.id)}" data-value="cancelled" class="px-2 py-1 rounded-lg text-[11px] font-medium text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition" title="${isAr ? "إلغاء الموعد" : "Cancel appointment"}">
                          ${isAr ? "إلغاء" : "Cancel"}
                        </button>
                      `
                      }
                    </div>
                  </td>
                </tr>
              `;
                      })
                      .join("")
              }
              <tr id="no-appointments-filtered" class="hidden">
                <td colspan="6" class="text-center py-12 text-slate-400">
                  <div class="space-y-2">
                    <p class="text-xs text-slate-500">${isAr ? "لا توجد مواعيد مطابقة لهذا التاريخ أو الفلتر المحدد" : "No appointments match this date or filter"}</p>
                    <button onclick="setDateFilter('all')" class="px-3.5 py-1.5 bg-amber-50 hover:bg-amber-100 text-amber-800 rounded-xl text-xs font-bold transition border border-amber-200 shadow-sm">
                      ${isAr ? `عرض جميع المواعيد والأرشيف (${appointments.length})` : `Show all appointments & archive (${appointments.length})`}
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table></div>
        </div>
      </section>

      <!-- ========================================================================= -->
      <!-- TAB 2: LIVE INBOX -->
      <!-- ========================================================================= -->
      <section id="tab-content-inbox" class="hidden space-y-4">
        <div class="rounded-3xl glass-card overflow-hidden">
          <div class="p-5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <div>
              <h3 class="text-sm font-black text-slate-900 dark:text-white">${isAr ? "قائمة الانتظار — محادثات تحتاج تدخل" : "Waiting Queue — Chats That Need a Human"}</h3>
              <div id="usage-line" class="text-[11px] text-slate-500 mt-1" dir="auto"></div>
              <div id="reminders-line" class="text-[11px] text-slate-500 mt-1" dir="auto"></div>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">${isAr ? "رسالة المريض، آخر رد للبوت، المطلوب منك، ومهلة الـ٢٤ ساعة الخاصة بواتساب" : "The patient's message, the bot's last reply, what you need to do, and the WhatsApp 24-hour window"}</p>
            </div>
            <button onclick="loadHandover()" class="px-3.5 py-1.5 rounded-xl bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-300 transition flex items-center gap-1.5 shadow-sm">
              ${icons.refresh}
              <span>${isAr ? "تحديث" : "Refresh"}</span>
            </button>
          </div>
          <div id="handover-list" class="divide-y divide-slate-100 dark:divide-slate-800/60 text-xs">
            <div class="text-center py-8 text-slate-400">${isAr ? "جاري التحميل..." : "Loading..."}</div>
          </div>
        </div>

        <div class="rounded-3xl glass-card overflow-hidden">
          <div class="p-5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <div>
              <h3 class="text-sm font-black text-slate-900 dark:text-white">${isAr ? "محادثات المرضى عبر واتساب" : "Patient WhatsApp Chats"}</h3>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">${isAr ? "متابعة فورية للمحادثات مع إمكانية إيقاف البوت للتدخل البشري والرد المباشر" : "Real-time conversation monitoring with bot pause for human takeover"}</p>
            </div>
            <button onclick="loadConversations()" class="px-3.5 py-1.5 rounded-xl bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-300 transition flex items-center gap-1.5 shadow-sm">
              ${icons.refresh}
              <span>${isAr ? "تحديث" : "Refresh"}</span>
            </button>
          </div>

          <div class="table-wrap"><table class="w-full text-start text-xs">
            <thead>
              <tr class="border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 font-bold bg-slate-50/80 dark:bg-slate-950/40">
                <th class="py-3 px-5">${isAr ? "رقم الهاتف" : "Phone Number"}</th>
                <th class="py-3 px-5">${isAr ? "المريض" : "Patient"}</th>
                <th class="py-3 px-5">${isAr ? "الحالة" : "Status"}</th>
                <th class="py-3 px-5">${isAr ? "آخر تفاعل" : "Last Interaction"}</th>
                <th class="py-3 px-5">${isAr ? "الإجراء" : "Action"}</th>
              </tr>
            </thead>
            <tbody id="conversations-body" class="divide-y divide-slate-100 dark:divide-slate-800/60">
              <tr><td colspan="5" class="text-center py-10 text-slate-400">${isAr ? "جاري تحميل المحادثات..." : "Loading chats..."}</td></tr>
            </tbody>
          </table></div>
        </div>
      </section>

      <!-- ========================================================================= -->
      <!-- TAB 3: CLINIC PROFILE, DOCTORS & SERVICES SETTINGS -->
      <!-- ========================================================================= -->
      <section id="tab-content-doctors" class="hidden space-y-6">
        <div class="p-6 rounded-3xl glass-card space-y-6">
          <!-- Clinic Core Info (Name, Address, Phone) -->
          <div class="space-y-4 pb-6 border-b border-slate-200 dark:border-slate-800">
            <div>
              <h3 class="text-sm font-black text-slate-900 dark:text-white">${isAr ? "بيانات وهوية العيادة الأساسية" : "Clinic Core Profile & Identity"}</h3>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">${isAr ? "يعتمد عليها المساعد الذكي للإجابة بدقة على المرضى حول اسم العيادة وعنوانها ورقم هاتف التواصل الرسمي" : "The AI assistant relies on these details to accurately answer patients about clinic name, address, and official contact phone"}</p>
            </div>
            <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label class="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5">${isAr ? "اسم العيادة الرسمي" : "Official Clinic Name"}</label>
                <input type="text" id="clinic-name-input" value="${esc(clinic.name)}" placeholder="${isAr ? "اسم العيادة" : "Clinic Name"}" class="w-full px-4 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 font-bold">
              </div>
              <div>
                <label class="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5">${isAr ? "عنوان العيادة بالتفصيل" : "Detailed Clinic Address"}</label>
                <input type="text" id="clinic-address-input" value="${esc(clinic.address)}" placeholder="${isAr ? "مثال: ٢٤ شارع التحرير، الدقي، الجيزة" : "e.g. 24 Tahrir St, Faisal, Giza"}" class="w-full px-4 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 font-medium">
              </div>
              <div>
                <label class="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5">${isAr ? "رقم هاتف التواصل للعيادة" : "Clinic Contact Phone"}</label>
                <input type="text" id="clinic-phone-input" value="${esc(clinic.phone)}" placeholder="مثال: +201001234567" class="w-full px-4 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 font-mono" dir="ltr">
              </div>
            </div>
          </div>

          <div class="flex items-center justify-between">
            <div>
              <h3 class="text-sm font-black text-slate-900 dark:text-white">${isAr ? "قائمة الأطباء والتخصصات" : "Doctors & Specialties List"}</h3>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">${isAr ? "يقرأ المساعد الذكي هذه القائمة لعرض الأطباء المتاحين بدقة للمرضى" : "The AI assistant reads this list to offer available doctors accurately to patients"}</p>
            </div>
            <button onclick="addDoctorRow()" class="px-3.5 py-2 bg-amber-400 hover:bg-amber-500 text-slate-950 rounded-xl text-xs font-black transition flex items-center gap-1.5 shadow-sm shadow-amber-400/20">
              ${icons.plus}
              <span>${isAr ? "إضافة طبيب" : "Add Doctor"}</span>
            </button>
          </div>

          <div id="doctors-list" class="space-y-3">
            ${clinic.doctors
              .map((d) => {
                const dh = (d as any).working_hours?.[0] || null;
                const offs = ((d as any).days_off || []) as string[];
                return `
              <div class="doctor-item rounded-2xl border border-slate-200 dark:border-slate-800 p-3 space-y-2">
                <div class="flex items-center gap-3">
                  <input type="text" value="${esc(d.name)}" placeholder="${isAr ? "اسم الطبيب" : "Doctor Name"}" class="doc-name px-4 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 flex-1">
                  <input type="text" value="${esc(d.specialty || "")}" placeholder="${isAr ? "التخصص" : "Specialty"}" class="doc-spec px-4 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 flex-1">
                  <button onclick="this.closest('.doctor-item').remove()" class="p-2.5 bg-rose-50 hover:bg-rose-100 text-rose-600 rounded-xl transition border border-rose-200">
                    ${icons.trash}
                  </button>
                </div>
                <div class="doc-schedule flex flex-wrap items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300">
                  <span class="font-bold">${isAr ? "ساعات الطبيب:" : "Doctor hours:"}</span>
                  <input type="time" class="doc-start px-2 py-1 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg font-mono" value="${dh ? dh[0] : ""}">
                  <span>${isAr ? "إلى" : "to"}</span>
                  <input type="time" class="doc-end px-2 py-1 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg font-mono" value="${dh ? dh[1] : ""}">
                  <span class="text-slate-400">${isAr ? "(فارغ = ساعات العيادة)" : "(empty = clinic hours)"}</span>
                  <span class="font-bold ms-2">${isAr ? "مدة الكشف:" : "Slot:"}</span>
                  <select class="doc-slot px-2 py-1 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg">
                    <option value="">${isAr ? "حسب العيادة" : "Clinic default"}</option>
                    ${[15, 20, 30, 45, 60].map((m) => `<option value="${m}" ${Number((d as any).slot_minutes) === m ? "selected" : ""}>${m}</option>`).join("")}
                  </select>
                  <span class="font-bold ms-2">${isAr ? "إجازة:" : "Off:"}</span>
                  ${[["sat", "س"], ["sun", "ح"], ["mon", "ن"], ["tue", "ث"], ["wed", "ر"], ["thu", "خ"], ["fri", "ج"]]
                    .map(([k, lbl]) => `<label class="flex items-center gap-0.5"><input type="checkbox" class="doc-off" data-day="${k}" ${offs.includes(k) ? "checked" : ""} class="rounded text-amber-500"><span>${lbl}</span></label>`)
                    .join("")}
                </div>
              </div>
            `;
              })
              .join("")}
          </div>

          <div class="pt-6 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <div>
              <h3 class="text-sm font-black text-slate-900 dark:text-white">${isAr ? "قائمة أسعار الكشوفات والخدمات" : "Services & Pricing List"}</h3>
            </div>
            <button onclick="addPriceRow()" class="px-3.5 py-2 bg-amber-400 hover:bg-amber-500 text-slate-950 rounded-xl text-xs font-black transition flex items-center gap-1.5 shadow-sm shadow-amber-400/20">
              ${icons.plus}
              <span>${isAr ? "إضافة خدمة" : "Add Service"}</span>
            </button>
          </div>

          <div id="prices-list" class="space-y-3">
            ${clinic.price_list
              .map(
                (p) => `
              <div class="flex items-center gap-3 price-item">
                <input type="text" value="${p.service}" placeholder="${isAr ? "الخدمة" : "Service"}" class="price-srv px-4 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 flex-1">
                <input type="text" value="${p.service_en ?? ""}" placeholder="${isAr ? "الاسم بالإنجليزي (اختياري)" : "English name (optional)"}" title="${isAr ? "يُستخدم في الردود الإنجليزية فقط. لو فاضي، الرد الإنجليزي بيقول الاسم زي ما هو مسجل." : "Used in English replies only. Empty means the English reply keeps the recorded name."}" class="price-srv-en px-4 py-2.5 bg-slate-50 dark:bg-slate-900 border ${p.service_en ? "border-slate-200 dark:border-slate-700/80" : "border-amber-300 dark:border-amber-700/60"} rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 flex-1">
                ${p.service_en ? "" : `<span class="text-[10px] text-amber-600 dark:text-amber-400 font-bold whitespace-nowrap">${isAr ? "محتاج اسم إنجليزي" : "needs English name"}</span>`}
                <input type="number" value="${p.price}" placeholder="${isAr ? "السعر" : "Price"}" class="price-val px-4 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 w-32 font-mono">
                <span class="text-xs text-slate-500 font-bold">${isAr ? "ج.م" : "EGP"}</span>
                <button onclick="this.parentElement.remove()" class="p-2.5 bg-rose-50 hover:bg-rose-100 text-rose-600 rounded-xl transition border border-rose-200">
                  ${icons.trash}
                </button>
              </div>
            `
              )
              .join("")}
          </div>

          <div class="pt-6 border-t border-slate-200 dark:border-slate-800 space-y-4">
            <div class="flex items-center justify-between flex-wrap gap-4">
              <div>
                <h3 class="text-sm font-black text-slate-900 dark:text-white">${isAr ? "مدة الكشف الافتراضية لكل موعد" : "Default Consultation Duration"}</h3>
                <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">${isAr ? "المدة الزمنية المخصصة لكل موعد (يتم تقسيم فترات الحجز المتاحة للمرضى آلياً بناءً عليها)" : "Time duration per slot (used to automatically split available booking slots)"}</p>
              </div>
              <div class="flex items-center gap-2">
                <select id="slot-minutes-select" class="px-4 py-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs font-bold text-slate-900 dark:text-white focus:outline-none focus:border-amber-500">
                  <option value="15" ${clinic.slot_minutes === 15 ? "selected" : ""}>${isAr ? "15 دقيقة" : "15 minutes"}</option>
                  <option value="20" ${!clinic.slot_minutes || clinic.slot_minutes === 20 ? "selected" : ""}>${isAr ? "20 دقيقة" : "20 minutes"}</option>
                  <option value="30" ${clinic.slot_minutes === 30 ? "selected" : ""}>${isAr ? "30 دقيقة" : "30 minutes"}</option>
                  <option value="45" ${clinic.slot_minutes === 45 ? "selected" : ""}>${isAr ? "45 دقيقة" : "45 minutes"}</option>
                  <option value="60" ${clinic.slot_minutes === 60 ? "selected" : ""}>${isAr ? "60 دقيقة (ساعة كاملة)" : "60 minutes (1 hour)"}</option>
                </select>
              </div>
            </div>
          </div>

          <div class="pt-6 border-t border-slate-200 dark:border-slate-800 space-y-4">
            <div>
              <h3 class="text-sm font-black text-slate-900 dark:text-white">${isAr ? "أوقات ومواعيد عمل العيادة الأسبوعية" : "Weekly Operating Hours"}</h3>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">${isAr ? "حدد ساعات العمل وأيام الإجازات لحساب فترات الحجز المتاحة بدقة والرد الآلي على استفسارات المرضى" : "Set working hours and off days to calculate available slots and answer patient queries"}</p>
            </div>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
              ${[
                { key: "sat", name: isAr ? "السبت" : "Saturday" },
                { key: "sun", name: isAr ? "الأحد" : "Sunday" },
                { key: "mon", name: isAr ? "الاثنين" : "Monday" },
                { key: "tue", name: isAr ? "الثلاثاء" : "Tuesday" },
                { key: "wed", name: isAr ? "الأربعاء" : "Wednesday" },
                { key: "thu", name: isAr ? "الخميس" : "Thursday" },
                { key: "fri", name: isAr ? "الجمعة" : "Friday" },
              ]
                .map((day) => {
                  const intervals = (clinic.working_hours as any)?.[day.key] || [];
                  const isOff = intervals.length === 0;
                  const first = intervals[0];
                  const start = Array.isArray(first) ? first[0] : first?.start || "09:00";
                  const end = Array.isArray(first) ? first[1] : first?.end || "22:00";
                  return `
                  <div class="p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-900/90 border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                    <div class="w-16 font-bold text-xs text-slate-900 dark:text-white">${day.name}</div>
                    <div class="flex items-center gap-2">
                      <input type="time" id="wh-start-${day.key}" value="${start}" ${isOff ? "disabled" : ""} class="px-2.5 py-1.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 font-mono disabled:opacity-30">
                      <span class="text-xs text-slate-400">${isAr ? "إلى" : "to"}</span>
                      <input type="time" id="wh-end-${day.key}" value="${end}" ${isOff ? "disabled" : ""} class="px-2.5 py-1.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 font-mono disabled:opacity-30">
                    </div>
                    <label class="flex items-center gap-1.5 cursor-pointer text-xs text-slate-700 dark:text-slate-300 select-none">
                      <input type="checkbox" id="wh-off-${day.key}" ${isOff ? "checked" : ""} data-act="day-off" data-value="${esc(day.key)}" class="rounded text-amber-500 focus:ring-0">
                      <span class="${isOff ? "text-rose-600 font-bold" : ""}">${isAr ? "إجازة" : "Day Off"}</span>
                    </label>
                  </div>
                `;
                })
                .join("")}
            </div>
          </div>

          <div class="pt-6 border-t border-slate-200 dark:border-slate-800 space-y-4">
            <div>
              <h3 class="text-sm font-black text-slate-900 dark:text-white">${isAr ? "قواعد الحجز والاستثناءات" : "Booking Rules & Exceptions"}</h3>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">${isAr ? "المنطقة الزمنية، آخر ميعاد يمكن حجزه في نفس اليوم، أقصى مدة للحجز مقدماً، فترات الراحة، وأيام الإجازات الرسمية" : "Timezone, same-day cutoff, how far ahead patients may book, breaks, and holiday closures"}</p>
            </div>

            <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label class="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5">${isAr ? "المنطقة الزمنية" : "Timezone"}</label>
                <select id="clinic-tz-select" class="w-full px-3 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500">
                  ${["Africa/Cairo", "Africa/Alexandria", "Asia/Riyadh", "Asia/Dubai", "Asia/Amman", "Asia/Beirut", "Europe/London", "UTC"]
                    .map((z) => `<option value="${z}" ${(clinic.tz || "Africa/Cairo") === z ? "selected" : ""}>${z}</option>`)
                    .join("")}
                </select>
              </div>
              <div>
                <label class="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5">${isAr ? "أقل مدة قبل الموعد (دقيقة)" : "Same-day cutoff (minutes)"}</label>
                <input type="number" min="0" step="15" id="min-lead-input" value="${clinic.min_lead_minutes ?? 0}" class="w-full px-3 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 font-mono">
                <p class="text-[11px] text-slate-400 mt-1">${isAr ? "0 = يسمح بالحجز في نفس اللحظة" : "0 = allow booking right now"}</p>
              </div>
              <div>
                <label class="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5">${isAr ? "نظام العيادة" : "Clinic system"}</label>
                <select id="queue-mode-select" class="w-full px-3 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500">
                  <option value="0" ${Number(clinic.queue_mode ?? 0) === 0 ? "selected" : ""}>${isAr ? "مواعيد محددة" : "Fixed appointments"}</option>
                  <option value="1" ${Number(clinic.queue_mode ?? 0) === 1 ? "selected" : ""}>${isAr ? "دور ورقم (طابور)" : "Turn number (queue)"}</option>
                </select>
                <p class="text-[11px] text-slate-400 mt-1">${isAr ? "في نظام الدور المريض بياخد رقم ومعاد تقريبي، ومفيش مواعيد" : "In queue mode the patient takes a number and an approximate time; there are no slots"}</p>
              </div>
              <div>
                <label class="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5">${isAr ? "أقصى حجز مقدماً (أيام)" : "Booking horizon (days)"}</label>
                <input type="number" min="0" step="1" id="horizon-input" value="${clinic.booking_horizon_days ?? 0}" class="w-full px-3 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 font-mono">
                <p class="text-[11px] text-slate-400 mt-1">${isAr ? "0 = بدون حد أقصى" : "0 = no limit"}</p>
              </div>
            </div>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div class="rounded-2xl bg-slate-50 dark:bg-slate-900/90 border border-slate-200 dark:border-slate-800 p-3.5 space-y-2">
                <div class="flex items-center justify-between">
                  <h4 class="text-xs font-black text-slate-900 dark:text-white">${isAr ? "فترات الراحة اليومية" : "Daily breaks"}</h4>
                  <button onclick="addBreakRow()" class="px-2.5 py-1 bg-amber-400 hover:bg-amber-500 text-slate-950 rounded-lg text-[11px] font-black">${isAr ? "إضافة راحة" : "Add break"}</button>
                </div>
                <div id="breaks-list" class="space-y-2">
                  ${(clinic.breaks || []).map((b) => `
                    <div class="flex items-center gap-2 break-row">
                      <select class="brk-day px-2 py-1.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px]">
                        <option value="">${isAr ? "كل الأيام" : "Every day"}</option>
                        ${[["sat", "السبت"], ["sun", "الأحد"], ["mon", "الاثنين"], ["tue", "الثلاثاء"], ["wed", "الأربعاء"], ["thu", "الخميس"], ["fri", "الجمعة"]]
                          .map(([k, n]) => `<option value="${k}" ${((b.days || []) as string[]).includes(k) ? "selected" : ""}>${n}</option>`)
                          .join("")}
                      </select>
                      <input type="time" class="brk-start px-2 py-1.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px] font-mono" value="${b.start}">
                      <span class="text-[11px] text-slate-400">${isAr ? "إلى" : "to"}</span>
                      <input type="time" class="brk-end px-2 py-1.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px] font-mono" value="${b.end}">
                      <button onclick="this.closest('.break-row').remove()" class="p-1.5 bg-rose-50 text-rose-600 rounded-lg border border-rose-200 text-[11px]">${isAr ? "حذف" : "Delete"}</button>
                    </div>`).join("")}
                </div>
              </div>

              <div class="rounded-2xl bg-slate-50 dark:bg-slate-900/90 border border-slate-200 dark:border-slate-800 p-3.5 space-y-2">
                <div class="flex items-center justify-between">
                  <h4 class="text-xs font-black text-slate-900 dark:text-white">${isAr ? "الإجازات الرسمية والإغلاقات" : "Holidays & closures"}</h4>
                  <button onclick="addHolidayRow()" class="px-2.5 py-1 bg-amber-400 hover:bg-amber-500 text-slate-950 rounded-lg text-[11px] font-black">${isAr ? "إضافة إجازة" : "Add holiday"}</button>
                </div>
                <div id="holidays-list" class="space-y-2">
                  ${(clinic.holidays || []).map((h) => `
                    <div class="flex items-center gap-2 holiday-row">
                      <input type="date" class="hol-date px-2 py-1.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px] font-mono" value="${h.date}">
                      <input type="text" class="hol-reason px-2 py-1.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px] flex-1" placeholder="${isAr ? "السبب (اختياري)" : "Reason (optional)"}" value="${esc(h.reason || "")}">
                      <button onclick="this.closest('.holiday-row').remove()" class="p-1.5 bg-rose-50 text-rose-600 rounded-lg border border-rose-200 text-[11px]">${isAr ? "حذف" : "Delete"}</button>
                    </div>`).join("")}
                </div>
              </div>
            </div>
          </div>

          ${role === "owner" || role === "platform_admin" ? `
          <div class="pt-6 border-t border-slate-200 dark:border-slate-800 space-y-3">
            <div>
              <h3 class="text-sm font-black text-slate-900 dark:text-white">${isAr ? "فريق العيادة" : "Clinic Team"}</h3>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">${isAr ? "أضف حساب استقبال يستخدم نفس لوحة التحكم لمتابعة المواعيد والمحادثات" : "Add a reception account that uses this same dashboard for appointments and chats"}</p>
            </div>
            <div id="team-list" class="space-y-2 text-xs text-slate-500">${isAr ? "جاري التحميل..." : "Loading..."}</div>
            <form onsubmit="addTeamMember(event)" class="flex flex-wrap items-center gap-2">
              <input type="email" id="team-email" required placeholder="reception@clinic.com" class="px-3 py-2 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono flex-1 min-w-[180px]" dir="ltr">
              <input type="password" id="team-password" required minlength="6" placeholder="${isAr ? "كلمة المرور (6 أحرف على الأقل)" : "Password (6+ chars)"}" class="px-3 py-2 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-xs flex-1 min-w-[160px]">
              <button type="submit" class="px-4 py-2 bg-amber-400 hover:bg-amber-500 text-slate-950 rounded-xl text-xs font-black">${isAr ? "إضافة حساب استقبال" : "Add reception account"}</button>
            </form>
          </div>` : ""}

          <div class="pt-4 flex justify-end">
            <button onclick="saveClinicSettings()" id="save-settings-btn" class="px-6 py-3 bg-amber-400 hover:bg-amber-500 text-slate-950 rounded-xl text-xs font-black transition flex items-center gap-2 shadow-md shadow-amber-400/20">
              <span>${isAr ? "حفظ التغييرات فوراً" : "Save Changes Now"}</span>
            </button>
          </div>
        </div>
      </section>

      <!-- ========================================================================= -->
      <!-- TAB 4: KNOWLEDGE BASE -->
      <!-- ========================================================================= -->
      <section id="tab-content-knowledge" class="hidden space-y-6">
        <div class="p-6 rounded-3xl glass-card space-y-6">
          <div class="flex items-center justify-between">
            <div>
              <h3 class="text-sm font-black text-slate-900 dark:text-white">${isAr ? "الأسئلة الشائعة والتعليمات الطبية المعتمدة" : "FAQ & Approved Medical Guidelines"}</h3>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">${isAr ? "إجابات مباشرة على استفسارات المرضى (مثل التأمين الصحي، العنوان، المواعيد) للرد الفوري بدقة 100%" : "Direct answers for patient questions (insurance, address, hours) for 100% accurate AI replies"}</p>
            </div>
            <button onclick="openAddFaqModal()" class="px-3.5 py-2 bg-amber-400 hover:bg-amber-500 text-slate-950 rounded-xl text-xs font-black transition flex items-center gap-1.5 shadow-sm shadow-amber-400/20">
              ${icons.plus}
              <span>${isAr ? "إضافة سؤال وجواب" : "Add FAQ Item"}</span>
            </button>
          </div>

          <div id="knowledge-list" class="space-y-3">
            <div class="text-center text-slate-400 text-xs py-8">${isAr ? "جاري تحميل الأسئلة..." : "Loading FAQs..."}</div>
          </div>
        </div>
      </section>

      <!-- ========================================================================= -->
      <!-- TAB 5: WHATSAPP CHANNELS -->
      <!-- ========================================================================= -->
      <section id="tab-content-channels" class="hidden space-y-6">
        <div class="p-6 rounded-3xl glass-card space-y-6">
          <div>
            <h3 class="text-sm font-black text-slate-900 dark:text-white">${isAr ? "مركز ربط رقم الواتساب" : "WhatsApp Connection Hub"}</h3>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">${isAr ? "اختر الطريقة المناسبة لربط رقم هاتف العيادة ليبدأ المساعد الذكي باستقبال رسائل المرضى" : "Select connection method for the clinic phone so the AI assistant can handle patient chats"}</p>
          </div>

          <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
            <!-- QR Code Card -->
            <div class="p-6 rounded-2xl bg-slate-50 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 space-y-4">
              <h4 class="text-xs font-black text-slate-900 dark:text-white flex items-center gap-2">
                <span>${isAr ? "الربط السريع عبر رمز الاستجابة (QR Code)" : "Quick Link via QR Code"}</span>
              </h4>
              <p class="text-xs text-slate-500 dark:text-slate-400">${isAr ? "افتح واتساب على الهاتف ثم توجه إلى الأجهزة المرتبطة ثم امسح الرمز التالي:" : "Open WhatsApp on your phone > Linked Devices > Link a Device, then scan:"}</p>
              
              <div class="p-6 bg-white dark:bg-slate-950 rounded-2xl border border-slate-200 dark:border-slate-800 flex flex-col items-center justify-center min-h-[200px] text-center" id="qr-container">
                <div class="text-slate-400 text-xs">${isAr ? "جاري فحص حالة واتساب..." : "Checking WhatsApp status..."}</div>
              </div>

              <button onclick="loadWhatsAppStatus()" class="w-full py-2.5 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 rounded-xl text-xs font-bold transition border border-slate-200 dark:border-slate-700 shadow-sm">
                ${isAr ? "تحديث حالة الاتصال" : "Refresh Connection Status"}
              </button>
            </div>

            <!-- Meta Cloud API Card -->
            <div class="p-6 rounded-2xl bg-slate-50 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 space-y-4">
              <h4 class="text-xs font-black text-slate-900 dark:text-white flex items-center gap-2">
                <span>${isAr ? "الربط السحابي الرسمي (Meta Cloud API)" : "Official Cloud API (Meta Cloud)"}</span>
                <span class="px-2 py-0.5 rounded-lg bg-slate-200 dark:bg-slate-800 text-[10px] font-bold text-slate-600 dark:text-slate-300">${isAr ? "قريباً" : "Coming soon"}</span>
              </h4>
              <p class="text-xs text-slate-500 dark:text-slate-400">${isAr ? "هذا الربط غير متاح في هذا الإصدار. لا تكتب بياناتك هنا: الطلب لا يُحفظ. للتشغيل الآن استخدم ربط QR أعلاه، أو اطلب من مشغّل النظام ربط رقمك عبر Meta Cloud API." : "Not available in this release. Do not type your credentials here: nothing is saved. Use the QR link above, or ask your operator to link the number through the Meta Cloud API."}</p>

              <div class="space-y-3 text-xs">
                <div>
                  <label class="block text-slate-700 dark:text-slate-300 mb-1 font-semibold">Phone Number ID</label>
                  <input type="text" id="meta-phone-id" disabled placeholder="105938472918234" class="w-full px-3.5 py-2.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 font-mono">
                </div>
                <div>
                  <label class="block text-slate-700 dark:text-slate-300 mb-1 font-semibold">Permanent Access Token</label>
                  <input type="password" id="meta-access-token" disabled placeholder="EAABwz..." class="w-full px-3.5 py-2.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 font-mono">
                </div>
                <div>
                  <label class="block text-slate-700 dark:text-slate-300 mb-1 font-semibold">WhatsApp Business Account ID (WABA ID)</label>
                  <input type="text" id="meta-waba-id" disabled placeholder="92837461928374" class="w-full px-3.5 py-2.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 font-mono">
                </div>
                <button disabled class="w-full py-2.5 bg-slate-200 dark:bg-slate-800 text-slate-500 dark:text-slate-400 rounded-xl text-xs font-black cursor-not-allowed">
                  ${isAr ? "غير متاح بعد" : "Not available yet"}
                </button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- ========================================================================= -->
      <!-- TAB 6: ANALYTICS -->
      <!-- ========================================================================= -->
      <section id="tab-content-analytics" class="hidden space-y-6">
        <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div class="p-6 rounded-3xl glass-card space-y-4">
            <h3 class="text-sm font-black text-slate-900 dark:text-white">${isAr ? "توزيع المواعيد خلال الأسبوع" : "Weekly Appointments Distribution"}</h3>
            <div class="h-48 flex items-end justify-between gap-2 pt-8">
              ${(isAr ? ["السبت", "الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس"] : ["Sat", "Sun", "Mon", "Tue", "Wed", "Thu"])
                .map((day, i) => {
                  const height = [45, 65, 85, 95, 75, 55][i];
                  return `
                  <div class="flex-1 flex flex-col items-center gap-2">
                    <div class="w-full bg-amber-400/50 hover:bg-amber-400 rounded-xl transition" style="height: ${height}%;"></div>
                    <span class="text-[11px] text-slate-500 font-medium">${day}</span>
                  </div>
                `;
                })
                .join("")}
            </div>
          </div>

          <div class="p-6 rounded-3xl glass-card space-y-4">
            <h3 class="text-sm font-black text-slate-900 dark:text-white">${isAr ? "أبرز أسباب الكشف والاستشارة" : "Top Reasons for Consultation"}</h3>
            <div class="space-y-3 text-xs">
              <div class="space-y-1">
                <div class="flex justify-between text-slate-700 dark:text-slate-300 font-medium"><span>${isAr ? "كشف عام واستشارة أولى" : "General checkup & initial consult"}</span><span class="font-mono text-amber-600 font-bold">55%</span></div>
                <div class="w-full h-2 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden"><div class="h-full bg-amber-400 rounded-full" style="width: 55%"></div></div>
              </div>
              <div class="space-y-1">
                <div class="flex justify-between text-slate-700 dark:text-slate-300 font-medium"><span>${isAr ? "متابعة ما بعد العلاج أو الفحص" : "Post-treatment or lab follow-up"}</span><span class="font-mono text-amber-600 font-bold">30%</span></div>
                <div class="w-full h-2 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden"><div class="h-full bg-amber-400 rounded-full" style="width: 30%"></div></div>
              </div>
              <div class="space-y-1">
                <div class="flex justify-between text-slate-700 dark:text-slate-300 font-medium"><span>${isAr ? "استفسار عن التأمين أو الأسعار" : "Pricing or insurance inquiry"}</span><span class="font-mono text-amber-600 font-bold">15%</span></div>
                <div class="w-full h-2 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden"><div class="h-full bg-amber-400 rounded-full" style="width: 15%"></div></div>
              </div>
            </div>
          </div>
        </div>
      </section>

    </main>
  </div>


  <!-- Direct Chat & Reply Modal -->
  <!-- Patient record -->
  <div id="patient-modal" class="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4 hidden">
    <div class="bg-white dark:bg-slate-900 rounded-3xl w-full max-w-2xl max-h-[85vh] flex flex-col overflow-hidden border border-slate-200 dark:border-slate-800 shadow-2xl">
      <div class="p-5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
        <div>
          <h3 id="patient-modal-name" class="text-sm font-black text-slate-900 dark:text-white">${isAr ? "ملف المريض" : "Patient record"}</h3>
          <p id="patient-modal-phone" class="text-xs font-mono text-slate-500 dark:text-slate-400" dir="ltr"></p>
        </div>
        <button onclick="document.getElementById('patient-modal').classList.add('hidden')" class="p-2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200">✕</button>
      </div>
      <div id="patient-modal-body" class="p-5 overflow-y-auto space-y-3 text-xs text-slate-700 dark:text-slate-300">${isAr ? "جاري التحميل..." : "Loading..."}</div>
    </div>
  </div>

  <!-- Reschedule -->
  <div id="reschedule-modal" class="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4 hidden">
    <div class="bg-white dark:bg-slate-900 rounded-3xl w-full max-w-lg flex flex-col overflow-hidden border border-slate-200 dark:border-slate-800 shadow-2xl">
      <div class="p-5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
        <div>
          <h3 class="text-sm font-black text-slate-900 dark:text-white">${isAr ? "تأجيل الموعد" : "Move the appointment"}</h3>
          <p id="reschedule-current" class="text-xs text-slate-500 dark:text-slate-400"></p>
        </div>
        <button onclick="document.getElementById('reschedule-modal').classList.add('hidden')" class="p-2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200">✕</button>
      </div>
      <div class="p-5 space-y-3 text-xs">
        <label class="block font-bold text-slate-700 dark:text-slate-300">${isAr ? "التاريخ الجديد" : "New date"}</label>
        <input id="reschedule-date" type="date" onchange="loadRescheduleSlots()" class="w-full px-3 py-2 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono">
        <div id="reschedule-slots" class="grid grid-cols-3 gap-2 max-h-64 overflow-y-auto">${isAr ? "اختر التاريخ الأول" : "Pick a date first"}</div>
        <div id="reschedule-error" class="hidden text-rose-600 font-bold"></div>
      </div>
    </div>
  </div>

  <div id="chat-modal" class="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4 hidden">
    <div class="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-3xl max-w-xl w-full flex flex-col h-[600px] shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-200">
      <!-- Modal Header -->
      <div class="p-4 border-b border-slate-100 dark:border-slate-700 flex items-center justify-between bg-slate-50/80 dark:bg-slate-900/50">
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-2xl bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center font-bold text-xl">
            💬
          </div>
          <div>
            <h3 id="chat-modal-patient-name" class="text-sm font-black text-slate-900 dark:text-white">المريض</h3>
            <p id="chat-modal-phone" class="text-xs font-mono text-slate-500 dark:text-slate-400" dir="ltr"></p>
          </div>
        </div>
        <div class="flex items-center gap-2">
          <span id="chat-modal-takeover-badge" class="px-2.5 py-1 rounded-full text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-300"></span>
          ${role === "owner" || role === "platform_admin" ? `<button id="chat-modal-erase-btn" onclick="openErasePatientModal()" class="px-2.5 py-1 rounded-xl text-[10px] font-bold bg-white text-rose-600 border border-rose-200 hover:bg-rose-50 dark:bg-slate-900 dark:border-rose-900 dark:text-rose-400 transition">${isAr ? "مسح بيانات المريض" : "Erase patient data"}</button>` : ""}
          <button onclick="closeChatModal()" class="text-slate-400 hover:text-slate-600 dark:hover:text-white text-2xl p-1 leading-none">&times;</button>
        </div>
      </div>

      <!-- Messages Body -->
      <div id="chat-modal-messages" class="flex-1 overflow-y-auto p-4 space-y-3 bg-slate-50/50 dark:bg-slate-900/50">
        <div class="text-center text-slate-400 text-xs py-10">${isAr ? "جاري تحميل الرسائل..." : "Loading messages..."}</div>
      </div>

      <!-- Quick Takeover Toggle & Send Input -->
      <div class="p-4 border-t border-slate-100 dark:border-slate-700 bg-white dark:bg-slate-800 space-y-3">
        <div class="flex items-center justify-between text-xs">
          <span id="chat-modal-status-text" class="text-slate-500 font-medium"></span>
          <button id="chat-modal-toggle-btn" onclick="toggleTakeoverFromModal()" class="px-3 py-1 rounded-xl text-xs font-bold transition shadow-sm"></button>
        </div>
        <div class="flex gap-2">
          <textarea id="chat-modal-input" rows="2" placeholder="${isAr ? "اكتب ردك للمريض هنا (سيصل فوراً لواتساب الخاص به)..." : "Type your reply to the patient (sent directly to WhatsApp)..."}" class="flex-1 px-3.5 py-2 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 resize-none font-medium"></textarea>
          <button id="chat-modal-send-btn" onclick="sendChatModalMessage()" class="px-5 bg-amber-400 hover:bg-amber-500 text-slate-950 font-black text-xs rounded-xl shadow-md transition flex items-center justify-center shrink-0 cursor-pointer">
            ${isAr ? "إرسال 🚀" : "Send 🚀"}
          </button>
        </div>
      </div>
    </div>
  </div>

  <!-- Patient Erasure Modal (2026-12-13): the route exists, so staff need a way to reach it. -->
  <div id="erase-patient-modal" class="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4 hidden">
    <div class="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-3xl max-w-md w-full p-6 space-y-4 shadow-2xl">
      <div class="flex items-center justify-between border-b border-slate-100 dark:border-slate-700 pb-3">
        <h3 class="text-sm font-bold text-slate-900 dark:text-white">${isAr ? "مسح بيانات المريض" : "Erase patient data"}</h3>
        <button onclick="closeErasePatientModal()" class="text-slate-400 hover:text-slate-600 dark:hover:text-white text-lg">&times;</button>
      </div>
      <p class="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
        ${isAr ? "هيتمسح كل كلام المحادثة والاسم. الموعد نفسه بيفضل في سجل العيادة. الحذف نهائي." : "Every message in this conversation and the patient's name will be deleted. The appointment record stays in the clinic's own log. This cannot be undone."}
      </p>
      <p class="text-xs font-mono text-slate-500 dark:text-slate-400" dir="ltr" id="erase-patient-phone"></p>
      <label class="flex items-start gap-2 text-xs text-slate-700 dark:text-slate-200 font-semibold">
        <input type="checkbox" id="erase-patient-confirm" class="mt-0.5">
        <span>${isAr ? "أيوه، عايز أمسح البيانات دي نهائي." : "Yes, delete this data permanently."}</span>
      </label>
      <p id="erase-patient-status" class="text-xs font-bold text-rose-600 dark:text-rose-400"></p>
      <div class="flex items-center justify-end gap-2">
        <button onclick="closeErasePatientModal()" class="px-4 py-2 rounded-xl text-xs font-bold bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-200">${isAr ? "إلغاء" : "Cancel"}</button>
        <button id="erase-patient-confirm-btn" onclick="confirmErasePatient()" class="px-4 py-2 rounded-xl text-xs font-black bg-rose-600 hover:bg-rose-700 text-white shadow-md transition">${isAr ? "امسح البيانات" : "Erase"}</button>
      </div>
    </div>
  </div>

  <!-- Manual Booking Modal -->
  <div id="manual-booking-modal" class="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-sm flex items-center justify-center p-4 hidden">
    <div class="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-3xl max-w-md w-full p-6 space-y-4 shadow-2xl">
      <div class="flex items-center justify-between border-b border-slate-100 dark:border-slate-700 pb-3">
        <h3 class="text-sm font-bold text-slate-900 dark:text-white">${isAr ? "إضافة موعد يدوي" : "Add Manual Booking"}</h3>
        <button onclick="closeManualBookingModal()" class="text-slate-400 hover:text-slate-600 dark:hover:text-white text-lg">&times;</button>
      </div>
      <form onsubmit="submitManualBooking(event)" class="space-y-3">
        <div>
          <label class="block text-xs text-slate-700 dark:text-slate-300 mb-1 font-semibold">${isAr ? "اسم المريض" : "Patient Name"}</label>
          <input type="text" id="mb-name" required placeholder="${isAr ? "مثال: كريم مصطفى" : "e.g. John Doe"}" class="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500">
        </div>
        <div>
          <label class="block text-xs text-slate-700 dark:text-slate-300 mb-1 font-semibold">${isAr ? "رقم الهاتف" : "Phone Number"}</label>
          <input type="tel" id="mb-phone" required placeholder="${isAr ? "+2010..." : "+2010..."}" class="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 font-mono">
        </div>
        <div>
          <label class="block text-xs text-slate-700 dark:text-slate-300 mb-1 font-semibold">${isAr ? "الطبيب" : "Doctor"}</label>
          <select id="mb-doctor" class="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500">
            ${clinic.doctors.map((d) => {
              const docLabel = isAr ? `${d.name} (${d.specialty || ""})` : `${d.name} (${d.specialty ? (d.specialty.includes("باطنة") ? "Internal Medicine" : d.specialty.includes("أسنان") ? "Dentistry" : d.specialty) : ""})`;
              return `<option value="${esc(d.name)}">${esc(docLabel)}</option>`;
            }).join("")}
          </select>
        </div>
        <div>
          <label class="block text-xs text-slate-700 dark:text-slate-300 mb-1 font-semibold">${isAr ? "موعد الكشف" : "Appointment Time"}</label>
          <input type="datetime-local" id="mb-start" required class="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500">
        </div>
        <div class="flex justify-end gap-2 pt-2">
          <button type="button" onclick="closeManualBookingModal()" class="px-4 py-2 text-xs text-slate-500 hover:text-slate-700">${isAr ? "إلغاء" : "Cancel"}</button>
          <button type="submit" class="px-5 py-2 bg-amber-400 hover:bg-amber-500 text-slate-950 rounded-xl text-xs font-black transition shadow-sm">${isAr ? "حفظ الموعد" : "Save Booking"}</button>
        </div>
      </form>
    </div>
  </div>

  <!-- Add FAQ Modal -->
  <div id="add-faq-modal" class="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-sm flex items-center justify-center p-4 hidden">
    <div class="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-3xl max-w-md w-full p-6 space-y-4 shadow-2xl">
      <div class="flex items-center justify-between border-b border-slate-100 dark:border-slate-700 pb-3">
        <h3 id="faq-modal-title" class="text-sm font-bold text-slate-900 dark:text-white">${isAr ? "إضافة سؤال وجواب لقاعدة المعرفة" : "Add Question & Answer to Knowledge Base"}</h3>
        <button onclick="closeAddFaqModal()" class="text-slate-400 hover:text-slate-600 dark:hover:text-white text-lg">&times;</button>
      </div>
      <form onsubmit="submitAddFaq(event)" class="space-y-3">
        <input type="hidden" id="faq-id" value="">
        <div>
          <label class="block text-xs text-slate-700 dark:text-slate-300 mb-1 font-semibold">${isAr ? "السؤال أو الموضوع" : "Question / Topic"}</label>
          <input type="text" id="faq-title" required placeholder="${isAr ? "مثال: ما هو عنوان العيادة بالتفصيل؟" : "e.g. What is the exact clinic address?"}" class="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500">
        </div>
        <div>
          <label class="block text-xs text-slate-700 dark:text-slate-300 mb-1 font-semibold">${isAr ? "الكلمات المفتاحية (مفصولة بفاصلة)" : "Keywords (comma separated)"}</label>
          <input type="text" id="faq-keywords" placeholder="${isAr ? "عنوان، مكان، لوكيشن، خريطة" : "address, location, map, directions"}" class="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500">
        </div>
        <div>
          <label class="block text-xs text-slate-700 dark:text-slate-300 mb-1 font-semibold">${isAr ? "الإجابة المعتمدة" : "Approved Answer"}</label>
          <textarea id="faq-answer" required rows="3" placeholder="${isAr ? "اكتب الإجابة الدقيقة التي سيرد بها المساعد على المريض..." : "Enter the exact reply the AI assistant should send to the patient..."}" class="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500"></textarea>
        </div>
        <div class="flex justify-end gap-2 pt-2">
          <button type="button" onclick="closeAddFaqModal()" class="px-4 py-2 text-xs text-slate-500 hover:text-slate-700">${isAr ? "إلغاء" : "Cancel"}</button>
          <button type="submit" class="px-5 py-2 bg-amber-400 hover:bg-amber-500 text-slate-950 rounded-xl text-xs font-black transition shadow-sm">${isAr ? "حفظ السؤال" : "Save Question"}</button>
        </div>
      </form>
    </div>
  </div>

  <!-- Client-Side Dashboard Script -->
  <script>
    const currentClinicId = ${clinic.id};
    const serverLang = '${lang}';
    let currentLang = serverLang;

    // Auto-sync client language with stored preference if no explicit query parameter is provided
    const storedLang = localStorage.getItem('llm_portal_lang');
    const urlParams = new URLSearchParams(window.location.search);
    if (!urlParams.has('lang') && storedLang && (storedLang === 'ar' || storedLang === 'en') && storedLang !== serverLang) {
      urlParams.set('lang', storedLang);
      window.location.search = urlParams.toString();
    }

    const PORTAL_I18N = {
      ar: {
        "portal.appointments.title": "جدول المواعيد",
        "portal.appointments.subtitle": "إدارة ومتابعة المواعيد وحضور المرضى اليومية",
        "portal.appointments.newAppointment": "حجز موعد يدوي",
        "portal.appointments.export": "تصدير Excel",
        "portal.appointments.dateTime": "التاريخ والوقت",
        "portal.appointments.patient": "اسم المريض",
        "portal.appointments.phone": "الهاتف",
        "portal.appointments.doctor": "الطبيب والتخصص",
        "portal.appointments.status": "حالة الحضور والكشف",
        "portal.appointments.actions": "الإجراءات السريعة للأدمن",
        "portal.nav.appointments": "جدول المواعيد",
        "portal.nav.inbox": "محادثات واتساب",
        "portal.nav.doctors": "بيانات العيادة والأطباء",
        "portal.nav.knowledge": "الأسئلة الشائعة",
        "portal.nav.channels": "ربط واتساب",
        "portal.nav.analytics": "الإحصائيات والتقارير",
        "todayAppointments": "مواعيد اليوم",
        "waitingPatients": "في الانتظار حالياً",
        "tomorrow": "غداً",
        "upcoming": "المواعيد القادمة",
        "past": "السابقة والأرشيف",
        "all": "كل الحجوزات",
        "langSwitch": "English"
      },
      en: {
        "portal.appointments.title": "Appointments Schedule",
        "portal.appointments.subtitle": "Manage daily patient appointments & attendance",
        "portal.appointments.newAppointment": "Manual Booking",
        "portal.appointments.export": "Export Excel",
        "portal.appointments.dateTime": "Date & Time",
        "portal.appointments.patient": "Patient Name",
        "portal.appointments.phone": "Phone",
        "portal.appointments.doctor": "Doctor & Specialty",
        "portal.appointments.status": "Attendance Status",
        "portal.appointments.actions": "Actions",
        "portal.nav.appointments": "Appointments",
        "portal.nav.inbox": "WhatsApp Chats",
        "portal.nav.doctors": "Clinic & Doctors",
        "portal.nav.knowledge": "FAQ & Medical KB",
        "portal.nav.channels": "WhatsApp Link",
        "portal.nav.analytics": "Analytics & Reports",
        "todayAppointments": "Today",
        "waitingPatients": "Waiting Room",
        "tomorrow": "Tomorrow",
        "upcoming": "Upcoming",
        "past": "Past & Archive",
        "all": "All Bookings",
        "langSwitch": "العربية"
      }
    };

    function togglePortalLanguage() {
      const nextLang = currentLang === 'ar' ? 'en' : 'ar';
      localStorage.setItem('llm_portal_lang', nextLang);
      document.cookie = 'portal_lang=' + nextLang + '; path=/; max-age=31536000';
      const url = new URL(window.location.href);
      url.searchParams.set('lang', nextLang);
      window.location.href = url.toString();
    }

    function applyPortalLanguage(lang) {
      currentLang = lang;
      localStorage.setItem('llm_portal_lang', lang);
      document.cookie = 'portal_lang=' + lang + '; path=/; max-age=31536000';
      const url = new URL(window.location.href);
      url.searchParams.set('lang', lang);
      window.location.href = url.toString();
    }

    function switchClinic(id) {
      window.location.href = '/portal?clinic_id=' + id + '&lang=' + currentLang;
    }

    function switchTab(tabId) {
      window.currentActiveTab = tabId;
      localStorage.setItem('llm_active_tab', tabId);
      const url = new URL(window.location.href);
      url.searchParams.set('tab', tabId);
      window.history.replaceState({}, '', url.toString());
      const isAr = currentLang === 'ar';
      const titles = {
        appointments: isAr ? ['جدول المواعيد', 'إدارة ومتابعة المواعيد وحضور المرضى اليومية'] : ['Appointments Schedule', 'Manage daily patient appointments & attendance'],
        inbox: isAr ? ['محادثات واتساب', 'متابعة فورية للمحادثات مع إمكانية الرد المباشر'] : ['WhatsApp Chats', 'Real-time conversation monitoring with direct replies'],
        doctors: isAr ? ['بيانات العيادة والأطباء', 'إعدادات هوية العيادة، العنوان، أرقام التواصل، الأطباء، الأسعار ومواعيد العمل'] : ['Clinic & Doctors', 'Clinic profile, address, contacts, doctors, pricing & working hours'],
        knowledge: isAr ? ['الأسئلة الشائعة', 'قاعدة المعرفة الطبية المعتمدة للرد التلقائي'] : ['FAQ & Knowledge Base', 'Approved medical guidelines for automatic AI replies'],
        channels: isAr ? ['ربط واتساب', 'إعدادات ربط رقم العيادة عبر QR أو Meta Cloud'] : ['WhatsApp Connection', 'Clinic WhatsApp setup via QR or Meta Cloud API'],
        analytics: isAr ? ['الإحصائيات والتقارير', 'نظرة تحليلية على أداء العيادة وأسباب الحجز'] : ['Analytics & Reports', 'Clinic performance insights & booking statistics']
      };

      ['appointments', 'inbox', 'doctors', 'knowledge', 'channels', 'analytics'].forEach(t => {
        const btn = document.getElementById('nav-btn-' + t);
        const section = document.getElementById('tab-content-' + t);
        if (btn && section) {
          if (t === tabId) {
            btn.className = 'sidebar-active w-full px-3.5 py-2.5 rounded-xl text-xs font-bold transition flex items-center gap-3';
            section.classList.remove('hidden');
          } else {
            btn.className = 'sidebar-inactive w-full px-3.5 py-2.5 rounded-xl text-xs font-bold transition flex items-center gap-3';
            section.classList.add('hidden');
          }
        }
      });

      if (titles[tabId]) {
        document.getElementById('page-title').textContent = titles[tabId][0];
        document.getElementById('page-subtitle').textContent = titles[tabId][1];
      }

      if (tabId === 'inbox') { loadConversations(); loadHandover(); loadUsage(); loadReminders(); }
      if (tabId === 'knowledge') loadKnowledgeBase();
      if (tabId === 'doctors' && document.getElementById('team-list')) loadTeam();
      if (tabId === 'channels') loadWhatsAppStatus();
    }

    let currentDateFilter = 'today';
    window.currentDateFilter = 'today';
    let customSelectedDate = '${todayStr}';

    function setDateFilter(filterType, customVal = '') {
      currentDateFilter = filterType;
      window.currentDateFilter = filterType;
      if (customVal) customSelectedDate = customVal;
      localStorage.setItem('llm_appt_filter', filterType);
      if (customVal) localStorage.setItem('llm_appt_custom_date', customVal);
      const url = new URL(window.location.href);
      url.searchParams.set('filter', filterType);
      if (customVal) url.searchParams.set('date', customVal);
      else url.searchParams.delete('date');
      window.history.replaceState({}, '', url.toString());

      const isAr = currentLang === 'ar';
      const filterLabels = {
        today: isAr ? 'يعرض: مواعيد اليوم' : "Showing: Today's Appointments",
        waiting: isAr ? 'يعرض: المرضى الحاضرين في صالة الانتظار حالياً' : "Showing: Patients in Waiting Room",
        tomorrow: isAr ? 'يعرض: مواعيد غداً' : "Showing: Tomorrow's Appointments",
        upcoming: isAr ? 'يعرض: المواعيد القادمة' : "Showing: Upcoming Appointments",
        past: isAr ? 'يعرض: سجل الحجوزات السابقة (الأرشيف)' : "Showing: Past Appointments Archive",
        all: isAr ? 'يعرض: جميع المواعيد المسجلة' : "Showing: All Recorded Appointments",
        custom: isAr ? ('يعرض: مواعيد يوم ' + customSelectedDate) : ('Showing: Appointments for ' + customSelectedDate)
      };

      const lbl = document.getElementById('active-filter-label');
      if (lbl && filterLabels[filterType]) {
        lbl.textContent = filterLabels[filterType];
      }

      ['today', 'waiting', 'tomorrow', 'upcoming', 'past', 'all'].forEach(b => {
        const btn = document.getElementById('date-btn-' + b);
        if (!btn) return;
        if (b === filterType) {
          btn.className = 'px-3.5 py-1.5 rounded-xl text-xs font-bold transition bg-amber-400 text-slate-950 shadow-sm flex items-center gap-1.5';
        } else {
          btn.className = 'px-3.5 py-1.5 rounded-xl text-xs font-bold transition text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 flex items-center gap-1.5';
        }
      });

      filterAppointments();
    }

    function filterAppointments() {
      const q = (document.getElementById('appointment-search')?.value || '').toLowerCase();
      const doc = document.getElementById('doctor-filter')?.value || '';
      const status = document.getElementById('status-filter')?.value || '';
      const rows = document.querySelectorAll('.appt-row');
      const todayDate = '${todayStr}';
      const tomorrowDate = '${tomorrowStr}';

      let visibleCount = 0;

      rows.forEach(r => {
        const rowDate = r.getAttribute('data-date') || '';
        const searchVal = (r.getAttribute('data-search') || '').toLowerCase();
        const docVal = r.getAttribute('data-doctor') || '';
        const statusVal = r.getAttribute('data-status') || '';
        const attStatusVal = r.getAttribute('data-att-status') || '';

        let matchDate = true;
        if (currentDateFilter === 'today') {
          matchDate = (rowDate === todayDate);
        } else if (currentDateFilter === 'waiting') {
          matchDate = (attStatusVal === 'arrived');
        } else if (currentDateFilter === 'tomorrow') {
          matchDate = (rowDate === tomorrowDate);
        } else if (currentDateFilter === 'upcoming') {
          matchDate = (rowDate > todayDate);
        } else if (currentDateFilter === 'past') {
          matchDate = (rowDate < todayDate);
        } else if (currentDateFilter === 'custom') {
          matchDate = (rowDate === customSelectedDate);
        } else if (currentDateFilter === 'all') {
          matchDate = true;
        }

        const matchText = !q || searchVal.includes(q);
        const matchDoc = !doc || docVal === doc;
        const matchStatus = !status || statusVal === status;

        const isVisible = matchDate && matchText && matchDoc && matchStatus;
        r.style.display = isVisible ? '' : 'none';
        if (isVisible) visibleCount++;
      });

      const emptyRow = document.getElementById('no-appointments-filtered');
      if (emptyRow) {
        emptyRow.classList.toggle('hidden', visibleCount > 0);
      }
    }

    async function queueLoad() {
      const box = document.getElementById('queue-list');
      if (!box) return;
      const isAr = currentLang === 'ar';
      try {
        const res = await fetch('/api/portal/queue');
        const data = await res.json();
        const avg = document.getElementById('queue-avg');
        if (avg) avg.textContent = data.average_minutes ? (isAr ? '(متوسط ' + data.average_minutes + ' دقيقة)' : '(~' + data.average_minutes + ' min each)') : (isAr ? '(مفيش متوسط لسه)' : '(no average yet)');
        if (!data.tickets || data.tickets.length === 0) {
          box.innerHTML = isAr ? 'مفيش حد في الطابور دلوقتي' : 'Nobody is in the queue right now';
          return;
        }
        box.innerHTML = data.tickets.map(function (t) {
          const who = t.name || t.phone || '';
          const statusLabel = ({ waiting: isAr ? 'منتظر' : 'waiting', called: isAr ? 'اتنده' : 'called', in_service: isAr ? 'في الكشف' : 'in service' })[t.status] || t.status;
          const meta = statusLabel + (t.ahead ? (isAr ? ' · قبله ' + t.ahead : ' · ' + t.ahead + ' ahead') : '') + (t.estimate_at ? ' · ' + t.estimate_at : '');
          const btn = function (status, label, cls) {
            return '<button data-id="' + t.id + '" data-status="' + status + '" class="px-2 py-1 rounded-lg text-[10px] font-bold ' + cls + '">' + label + '</button>';
          };
          const callBtn = t.status === 'waiting' ? btn('called', isAr ? 'نادي' : 'Call', 'bg-emerald-500 text-white') : '';
          const startBtn = t.status === 'called' ? btn('in_service', isAr ? 'دخل' : 'Start', 'bg-amber-400 text-slate-950') : '';
          const doneBtn = t.status === 'in_service' ? btn('done', isAr ? 'خلص' : 'Done', 'bg-slate-800 text-white') : '';
          const dropBtn = btn('dropped', isAr ? 'شيل' : 'Drop', 'bg-rose-100 text-rose-700');
          return '<div class="flex items-center justify-between gap-2 py-1.5 border-b border-amber-200/50 dark:border-amber-500/20 last:border-0">'
            + '<div class="font-mono font-black text-slate-900 dark:text-white">#' + t.number + '</div>'
            + '<div class="flex-1">' + who + ' <span class="text-[10px] text-slate-500">' + meta + '</span></div>'
            + '<div class="flex gap-1">' + callBtn + startBtn + doneBtn + dropBtn + '</div></div>';
        }).join('');
        box.onclick = function (ev) {
          const b = ev.target.closest('button[data-id]');
          if (b) queueTicket(b.getAttribute('data-id'), b.getAttribute('data-status'));
        };
      } catch {
        box.textContent = isAr ? 'تعذر تحميل الطابور' : 'Could not load the queue';
      }
    }
    async function queueCallNext() {
      await fetch('/api/portal/queue/call-next', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      queueLoad();
    }
    async function queueTicket(id, status) {
      await fetch('/api/portal/queue/ticket-status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: id, status: status }) });
      queueLoad();
    }
    async function queueClose() {
      await fetch('/api/portal/queue/close', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      queueLoad();
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', queueLoad); else queueLoad();

    async function updateAttendance(id, attendance_status) {
      const isAr = currentLang === 'ar';
      try {
        const res = await fetch('/api/portal/appointments/' + id + '/attendance', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ attendance_status })
        });
        if (res.ok) {
          localStorage.setItem('llm_active_tab', window.currentActiveTab || 'appointments');
          localStorage.setItem('llm_appt_filter', currentDateFilter || 'today');
          if (customSelectedDate) localStorage.setItem('llm_appt_custom_date', customSelectedDate);
          location.reload();
        } else {
          const err = await res.json().catch(() => ({}));
          alert(err.error || (isAr ? 'فشل في تحديث حالة الحضور' : 'Failed to update attendance status'));
        }
      } catch {
        alert(isAr ? 'حدث خطأ في الاتصال بالخادم' : 'Server connection error');
      }
    }

    async function callNextPatient() {
      const isAr = currentLang === 'ar';
      try {
        const res = await fetch('/api/portal/appointments/call-next', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clinic_id: currentClinicId })
        });
        const data = await res.json();
        if (res.ok) {
          if (data.called) {
            alert(isAr ? ('تم استدعاء المريض: ' + data.called.name + ' ودخوله للعيادة 🩺') : ('Patient called: ' + data.called.name + ' - Proceeding to clinic room 🩺'));
          } else {
            alert(data.message || (isAr ? 'لا يوجد مرضى في صالة الانتظار حالياً' : 'No patients in waiting room currently'));
          }
          location.reload();
        } else {
          alert(data.error || (isAr ? 'فشل في استدعاء المريض التالي' : 'Failed to call next patient'));
        }
      } catch {
        alert(isAr ? 'حدث خطأ في الاتصال بالخادم' : 'Server connection error');
      }
    }

    async function updateApptStatus(id, status) {
      const isAr = currentLang === 'ar';
      try {
        const res = await fetch('/api/portal/appointments/' + id + '/status', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status })
        });
        if (res.ok) {
          localStorage.setItem('llm_active_tab', window.currentActiveTab || 'appointments');
          localStorage.setItem('llm_appt_filter', currentDateFilter || 'today');
          if (customSelectedDate) localStorage.setItem('llm_appt_custom_date', customSelectedDate);
          location.reload();
        } else {
          alert(isAr ? 'فشل في تعديل حالة الموعد' : 'Failed to update appointment status');
        }
      } catch {
        alert(isAr ? 'حدث خطأ في الاتصال' : 'Connection error');
      }
    }

    let currentChatPhone = null;
    let currentChatName = null;
    let previousEscalationCount = 0;

    function playEscalationChime() {
      try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.type = "sine";
        osc.frequency.setValueAtTime(587.33, ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.15);
        gain.gain.setValueAtTime(0.25, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.35);
        osc.start();
        osc.stop(ctx.currentTime + 0.35);
      } catch (e) {}
    }

    async function checkUrgentEscalations() {
      const isAr = currentLang === 'ar';
      try {
        const res = await fetch('/api/portal/inbox?clinic_id=' + currentClinicId);
        const data = await res.json();
        const convs = data.conversations || [];
        const urgentChats = convs.filter(c => c.human_takeover || c.state === 'escalate');
        const count = urgentChats.length;

        const badge = document.getElementById('nav-inbox-badge');
        const banner = document.getElementById('urgent-escalation-banner');
        const countEl = document.getElementById('urgent-escalation-count');

        if (count > 0) {
          if (badge) {
            badge.textContent = count;
            badge.classList.remove('hidden');
          }
          if (banner) {
            banner.classList.remove('hidden');
          }
          if (countEl) {
            countEl.textContent = count;
          }
          if (count > previousEscalationCount) {
            playEscalationChime();
          }
        } else {
          if (badge) badge.classList.add('hidden');
          if (banner) banner.classList.add('hidden');
        }
        previousEscalationCount = count;

        const inboxTab = document.getElementById('tab-content-inbox');
        if (inboxTab && !inboxTab.classList.contains('hidden')) {
          renderConversationsTable(convs);
        }
      } catch (e) {
        console.error('Failed to check escalations:', e);
      }
    }

    function renderConversationsTable(conversations) {
      const isAr = currentLang === 'ar';
      const tbody = document.getElementById('conversations-body');
      if (!tbody) return;
      if (!conversations || conversations.length === 0) {
        tbody.innerHTML = '<tr><td colspan="5" class="text-center py-10 text-slate-400">' + (isAr ? 'لا توجد محادثات نشطة حالياً' : 'No active chats currently') + '</td></tr>';
        return;
      }
      // Built as nodes with textContent and listeners attached in script (review H1, round 2).
      // A patient types their own name: nothing from a row may reach innerHTML or an inline handler.
      tbody.innerHTML = '';
      conversations.forEach(function (c) {
        const needsReply = Boolean(c.human_takeover || c.state === 'escalate');
        const phone = c.phone == null ? '' : String(c.phone);
        const name = c.name == null ? '' : String(c.name);

        const tr = document.createElement('tr');
        tr.className = needsReply
          ? 'bg-rose-50/70 dark:bg-rose-950/20 border-r-4 border-rose-500'
          : 'hover:bg-amber-50/50 dark:hover:bg-slate-800/40 transition';

        const phoneTd = document.createElement('td');
        phoneTd.className = 'py-3.5 px-5 font-mono text-amber-700 dark:text-amber-400 font-bold';
        phoneTd.dir = 'ltr';
        phoneTd.textContent = phone;

        const nameTd = document.createElement('td');
        nameTd.className = 'py-3.5 px-5 font-bold text-slate-900 dark:text-white';
        const nameWrap = document.createElement('div');
        nameWrap.className = 'flex items-center gap-1.5';
        const nameSpan = document.createElement('span');
        nameSpan.textContent = name || (isAr ? 'غير مسجل' : 'Unregistered');
        nameWrap.appendChild(nameSpan);
        if (needsReply) {
          const badge = document.createElement('span');
          badge.className = 'text-[10px] px-1.5 py-0.5 rounded-full bg-rose-600 text-white font-black animate-pulse';
          badge.textContent = isAr ? 'بانتظار ردك' : 'Needs Reply';
          nameWrap.appendChild(badge);
        }
        nameTd.appendChild(nameWrap);

        const stateTd = document.createElement('td');
        stateTd.className = 'py-3.5 px-5';
        const statePill = document.createElement('span');
        statePill.className = needsReply
          ? 'px-2.5 py-1 rounded-full text-[11px] font-black bg-rose-100 text-rose-800 dark:bg-rose-900/60 dark:text-rose-200 border border-rose-300 dark:border-rose-700 flex items-center gap-1 w-max animate-pulse'
          : 'px-2.5 py-1 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200';
        statePill.textContent = needsReply ? '🚨 ' + (isAr ? 'مطلوب تدخل بشري' : 'Human Takeover') : (isAr ? 'رد آلي نشط' : 'AI Active');
        stateTd.appendChild(statePill);

        const timeTd = document.createElement('td');
        timeTd.className = 'py-3.5 px-5 text-slate-500 font-mono';
        timeTd.textContent = new Date(c.last_interaction_at).toLocaleTimeString(isAr ? 'ar-EG' : 'en-US');

        const actionsTd = document.createElement('td');
        const actionsWrap = document.createElement('div');
        actionsWrap.className = 'flex items-center gap-2';

        const chatBtn = document.createElement('button');
        chatBtn.className = 'px-3 py-1.5 rounded-xl font-black bg-amber-400 hover:bg-amber-500 text-slate-950 shadow-sm transition flex items-center gap-1 text-xs cursor-pointer hover:scale-105 active:scale-95';
        chatBtn.textContent = '💬 ' + (isAr ? 'عرض والرد' : 'Chat & Reply');
        chatBtn.addEventListener('click', function () { openChatModal(phone, name); });

        const toggleBtn = document.createElement('button');
        toggleBtn.className = 'px-2.5 py-1.5 rounded-xl font-bold transition text-xs ' + (needsReply
          ? 'bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300'
          : 'bg-rose-100 hover:bg-rose-200 text-rose-800 border border-rose-300');
        toggleBtn.textContent = needsReply ? (isAr ? 'إعادة للبوت' : 'Resume Bot') : (isAr ? 'إيقاف البوت' : 'Pause Bot');
        toggleBtn.addEventListener('click', function () { toggleTakeover(toggleBtn, phone, !c.human_takeover); });

        actionsWrap.appendChild(chatBtn);
        actionsWrap.appendChild(toggleBtn);
        actionsTd.appendChild(actionsWrap);

        tr.appendChild(phoneTd);
        tr.appendChild(nameTd);
        tr.appendChild(stateTd);
        tr.appendChild(timeTd);
        tr.appendChild(actionsTd);
        tbody.appendChild(tr);
      });

    }

    async function loadConversations() {
      const isAr = currentLang === 'ar';
      try {
        const res = await fetch('/api/portal/inbox?clinic_id=' + currentClinicId);
        const data = await res.json();
        renderConversationsTable(data.conversations || []);
      } catch (e) {
        console.error('Failed to load conversations:', e);
      }
    }

    async function openChatModal(phone, name) {
      const isAr = currentLang === 'ar';
      currentChatPhone = phone;
      currentChatName = name;

      document.getElementById('chat-modal-patient-name').textContent = name || (isAr ? 'المريض' : 'Patient');
      document.getElementById('chat-modal-phone').textContent = phone;
      document.getElementById('chat-modal').classList.remove('hidden');

      await refreshChatMessages();
    }

    function closeChatModal() {
      document.getElementById('chat-modal').classList.add('hidden');
      currentChatPhone = null;
      currentChatName = null;
    }

    function openErasePatientModal() {
      if (!currentChatPhone) return;
      const isAr = currentLang === 'ar';
      document.getElementById('erase-patient-phone').textContent = currentChatPhone;
      document.getElementById('erase-patient-confirm').checked = false;
      document.getElementById('erase-patient-status').textContent = '';
      document.getElementById('erase-patient-modal').classList.remove('hidden');
      document.getElementById('erase-patient-status').dataset.lang = isAr ? 'ar' : 'en';
    }

    function closeErasePatientModal() {
      document.getElementById('erase-patient-modal').classList.add('hidden');
    }

    async function confirmErasePatient() {
      if (!currentChatPhone) return;
      const isAr = document.getElementById('erase-patient-status').dataset.lang !== 'en';
      const status = document.getElementById('erase-patient-status');
      const btn = document.getElementById('erase-patient-confirm-btn');
      if (!document.getElementById('erase-patient-confirm').checked) {
        status.textContent = isAr ? 'لازم تأكد إنك عايز تمسح البيانات.' : 'Tick the box to confirm.';
        return;
      }
      btn.disabled = true;
      try {
        const res = await fetch('/api/portal/patients/' + encodeURIComponent(currentChatPhone) + '/erase', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ confirm: true }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          status.textContent = body.error || (isAr ? 'مسح البيانات فشل.' : 'Erasure failed.');
          return;
        }
        status.textContent = isAr
          ? 'اتمسح ' + (body.messages_deleted || 0) + ' رسالة، والاسم اتشال.'
          : 'Deleted ' + (body.messages_deleted || 0) + ' messages and cleared the name.';
        await refreshChatMessages();
      } catch (e) {
        status.textContent = isAr ? 'مسح البيانات فشل.' : 'Erasure failed.';
      } finally {
        btn.disabled = false;
      }
    }

    async function refreshChatMessages() {
      if (!currentChatPhone) return;
      const isAr = currentLang === 'ar';
      const container = document.getElementById('chat-modal-messages');
      try {
        const res = await fetch('/api/conversations/' + encodeURIComponent(currentChatPhone));
        const data = await res.json();
        const msgs = data.messages || [];

        const isTakeover = data.isHumanTakeover || data.state === 'escalate';
        const badge = document.getElementById('chat-modal-takeover-badge');
        const statusText = document.getElementById('chat-modal-status-text');
        const toggleBtn = document.getElementById('chat-modal-toggle-btn');

        if (isTakeover) {
          badge.textContent = isAr ? 'إشراف بشري نشط' : 'Human Takeover Active';
          badge.className = 'px-2.5 py-1 rounded-full text-[10px] font-bold bg-rose-100 text-rose-900 border border-rose-300';
          statusText.textContent = isAr ? 'البوت متوقف حالياً وأنت تتحدث مع المريض مباشرة' : 'Bot is paused. You are chatting directly.';
          toggleBtn.textContent = isAr ? 'إعادة تشغيل البوت' : 'Resume Bot';
          toggleBtn.className = 'px-3 py-1 rounded-xl text-xs font-bold bg-emerald-500 hover:bg-emerald-600 text-white transition shadow-sm cursor-pointer';
        } else {
          badge.textContent = isAr ? 'رد آلي نشط' : 'AI Bot Active';
          badge.className = 'px-2.5 py-1 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-900 border border-emerald-300';
          statusText.textContent = isAr ? 'البوت الذكي يرد تلقائياً' : 'AI Bot is responding automatically';
          toggleBtn.textContent = isAr ? 'إيقاف البوت والرد بنفسي' : 'Pause Bot & Take Over';
          toggleBtn.className = 'px-3 py-1 rounded-xl text-xs font-bold bg-amber-400 hover:bg-amber-500 text-slate-950 transition shadow-sm cursor-pointer';
        }

        if (msgs.length === 0) {
          container.innerHTML = '<div class="text-center text-slate-400 text-xs py-10">' + (isAr ? 'لا توجد رسائل سابقة مسجلة' : 'No recorded messages') + '</div>';
          return;
        }

        // Built as nodes with textContent: a patient message is text, never markup.
        container.innerHTML = '';
        msgs.forEach(function (m) {
          const isUser = m.role === 'user';
          const row = document.createElement('div');
          row.className = 'flex flex-col ' + (isUser ? 'items-start' : 'items-end');
          const bubble = document.createElement('div');
          bubble.className = 'max-w-[80%] px-4 py-2.5 rounded-2xl text-xs leading-relaxed ' + (isUser
            ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white border border-slate-200 dark:border-slate-700 shadow-sm rounded-tr-none'
            : 'bg-amber-400 text-slate-950 font-medium shadow-sm rounded-tl-none');
          bubble.textContent = m.content == null ? '' : String(m.content);
          const who = document.createElement('span');
          who.className = 'text-[10px] text-slate-400 mt-1 px-1';
          who.textContent = isUser ? (isAr ? 'المريض' : 'Patient') : (isAr ? 'العيادة / المساعد' : 'Clinic / Bot');
          row.appendChild(bubble);
          row.appendChild(who);
          container.appendChild(row);
        });

        container.scrollTop = container.scrollHeight;
      } catch (e) {
        console.error('Failed to load chat messages:', e);
      }
    }

    async function sendChatModalMessage() {
      if (!currentChatPhone) return;
      const isAr = currentLang === 'ar';
      const input = document.getElementById('chat-modal-input');
      const text = input.value.trim();
      if (!text) return;

      const btn = document.getElementById('chat-modal-send-btn');
      btn.disabled = true;
      btn.textContent = isAr ? 'جاري الإرسال...' : 'Sending...';

      try {
        const res = await fetch('/api/portal/inbox/' + encodeURIComponent(currentChatPhone) + '/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: text })
        });
        const data = await res.json();
        if (data.ok) {
          input.value = '';
          await refreshChatMessages();
          await checkUrgentEscalations();
        } else {
          alert(isAr ? 'فشل في إرسال الرسالة' : 'Failed to send message');
        }
      } catch (e) {
        alert(isAr ? 'حدث خطأ في الاتصال' : 'Connection error');
      } finally {
        btn.disabled = false;
        btn.textContent = isAr ? 'إرسال 🚀' : 'Send 🚀';
      }
    }

    async function toggleTakeoverFromModal() {
      if (!currentChatPhone) return;
      const isAr = currentLang === 'ar';
      const badge = document.getElementById('chat-modal-takeover-badge');
      const isCurrentlyTakeover = badge.textContent.includes('بشري') || badge.textContent.includes('Takeover');
      const enable = !isCurrentlyTakeover;

      try {
        const res = await fetch('/api/conversations/' + encodeURIComponent(currentChatPhone) + '/takeover', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enable })
        });
        const d = await res.json();
        if (d.ok) {
          await refreshChatMessages();
          await checkUrgentEscalations();
        }
      } catch (e) {
        alert(isAr ? 'حدث خطأ' : 'Error updating takeover');
      }
    }

    async function goToUrgentEscalationChat() {
      switchTab('inbox');
      try {
        const res = await fetch('/api/portal/inbox?clinic_id=' + currentClinicId);
        const data = await res.json();
        const convs = data.conversations || [];
        const urgentChat = convs.find(c => c.human_takeover || c.state === 'escalate');
        if (urgentChat) {
          await openChatModal(urgentChat.phone, urgentChat.name);
        } else {
          const el = document.getElementById('conversations-body');
          if (el) el.scrollIntoView({ behavior: 'smooth' });
        }
      } catch (e) {
        const el = document.getElementById('conversations-body');
        if (el) el.scrollIntoView({ behavior: 'smooth' });
      }
    }

    async function toggleTakeover(btn, phone, enable) {
      const isAr = currentLang === 'ar';
      btn.disabled = true;
      btn.textContent = isAr ? 'جاري...' : 'Saving...';
      try {
        const res = await fetch('/api/conversations/' + encodeURIComponent(phone) + '/takeover', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enable })
        });
        const d = await res.json();
        if (d.ok) {
          await loadConversations();
          await checkUrgentEscalations();
        } else {
          alert(isAr ? 'فشل في تغيير الحالة' : 'Failed to update takeover status');
        }
      } catch {
        alert(isAr ? 'حدث خطأ' : 'An error occurred');
      }
    }

    async function loadTeam() {
      const isAr = currentLang === 'ar';
      const box = document.getElementById('team-list');
      if (!box) return;
      try {
        const res = await fetch('/api/portal/users');
        if (!res.ok) {
          box.innerHTML = '<span class="text-rose-600">' + (isAr ? 'تعذر تحميل الفريق' : 'Could not load the team') + '</span>';
          return;
        }
        const data = await res.json();
        const users = data.users || [];
        // Built as nodes, not markup: the email is staff-entered, and the toggle carries its value
        // in the listener's closure rather than in an inline handler (review round 3, item 3).
        box.innerHTML = '';
        if (!users.length) {
          const empty = document.createElement('div');
          empty.className = 'text-slate-400';
          empty.textContent = isAr ? 'لا يوجد حسابات بعد' : 'No accounts yet';
          box.appendChild(empty);
          return;
        }
        users.forEach(function (u) {
          const label = u.role === 'owner' ? (isAr ? 'مالك' : 'Owner') : (isAr ? 'استقبال' : 'Reception');
          const state = u.active ? (isAr ? 'نشط' : 'Active') : (isAr ? 'موقوف' : 'Disabled');
          const row = document.createElement('div');
          row.className = 'flex items-center justify-between gap-3 rounded-xl border border-slate-200 dark:border-slate-800 px-3 py-2';
          const info = document.createElement('div');
          const emailEl = document.createElement('div');
          emailEl.className = 'font-mono text-slate-800 dark:text-slate-200';
          emailEl.setAttribute('dir', 'ltr');
          emailEl.textContent = String(u.email == null ? '' : u.email);
          const meta = document.createElement('div');
          meta.className = 'text-[11px] text-slate-500';
          meta.textContent = label + ' · ' + state;
          info.appendChild(emailEl);
          info.appendChild(meta);
          row.appendChild(info);
          if (u.role === 'receptionist') {
            const btn = document.createElement('button');
            btn.className = 'px-2.5 py-1 rounded-lg border text-[11px] font-bold ' + (u.active ? 'bg-rose-50 text-rose-700 border-rose-200' : 'bg-emerald-50 text-emerald-700 border-emerald-200');
            btn.textContent = u.active ? (isAr ? 'إيقاف' : 'Disable') : (isAr ? 'تشغيل' : 'Enable');
            const nextActive = !u.active;
            btn.addEventListener('click', function () { toggleTeamMember(Number(u.id), nextActive); });
            row.appendChild(btn);
          }
          box.appendChild(row);
        });
      } catch {
        box.innerHTML = '<span class="text-rose-600">' + (isAr ? 'تعذر تحميل الفريق' : 'Could not load the team') + '</span>';
      }
    }

    async function addTeamMember(e) {
      e.preventDefault();
      const isAr = currentLang === 'ar';
      const emailEl = document.getElementById('team-email');
      const passEl = document.getElementById('team-password');
      try {
        const res = await fetch('/api/portal/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: emailEl.value.trim(), password: passEl.value }),
        });
        const data = await res.json().catch(function () { return {}; });
        if (!res.ok) { alert(data.error || (isAr ? 'فشل إنشاء الحساب' : 'Could not create the account')); return; }
        emailEl.value = '';
        passEl.value = '';
        await loadTeam();
      } catch {
        alert(isAr ? 'حدث خطأ أثناء الإنشاء' : 'Error creating the account');
      }
    }

    async function toggleTeamMember(id, active) {
      try {
        const res = await fetch('/api/portal/users/' + id, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ active: active }),
        });
        const data = await res.json().catch(function () { return {}; });
        if (!res.ok) alert(data.error || 'Failed');
        await loadTeam();
      } catch {
        alert('Error');
      }
    }

    function notifKindLabel(kind) {
      const isAr = currentLang === 'ar';
      const map = {
        booking: isAr ? 'حجز جديد' : 'New booking',
        takeover: isAr ? 'المحادثة مع الموظف' : 'Staff handling',
        skipped: isAr ? 'البوت لم يرد' : 'Bot did not answer',
        reschedule: isAr ? 'تعديل موعد' : 'Rescheduled',
        // A patient asking for their data to be deleted must be visible to staff, or the request
        // sits unread (2026-12-13).
        data_deletion_request: isAr ? 'طلب مسح بيانات' : 'Data deletion request',
        cancellation: isAr ? 'إلغاء موعد' : 'Cancellation',
        no_show_notice: isAr ? 'مريض مجاش' : 'No-show',
        late_notice: isAr ? 'المريض هيتأخر' : 'Running late',
        attendance: isAr ? 'حضور / تأخير' : 'Arrival / running late',
        decline: isAr ? 'المريض مش جاي' : 'Patient not coming',
        // A patient asking for medical advice is not a turn the bot skipped (2026-12-24).
        medical_question: isAr ? 'سؤال طبي' : 'Medical question',
        emergency: isAr ? 'حالة طارئة' : 'Emergency',
      };
      return map[kind] || kind;
    }

    function notifKindClass(kind) {
      if (kind === 'emergency') return 'bg-rose-100 text-rose-800 border-rose-300 font-semibold';
      if (kind === 'skipped') return 'bg-rose-50 text-rose-700 border-rose-200';
      if (kind === 'booking') return 'bg-emerald-50 text-emerald-700 border-emerald-200';
      if (kind === 'data_deletion_request') return 'bg-rose-50 text-rose-700 border-rose-200';
      return 'bg-amber-50 text-amber-700 border-amber-200';
    }

    let currentFaqItems = [];

    /**
     * One delegated listener for the controls that used to carry inline handlers (review H1,
     * round 2). Values travel in data attributes as plain strings, so nothing a patient or a staff
     * member types can become JavaScript.
     */
    document.addEventListener('click', function (ev) {
      const el = ev.target && ev.target.closest ? ev.target.closest('[data-act]') : null;
      if (!el) return;
      const act = el.getAttribute('data-act');
      const id = el.getAttribute('data-id') || '';
      const value = el.getAttribute('data-value') || '';
      if (act === 'patient') openPatientRecord(el.getAttribute('data-phone') || '');
      else if (act === 'attendance') updateAttendance(id, value);
      else if (act === 'appt-status') updateApptStatus(id, value);
      else if (act === 'reschedule') openRescheduleModal(id, value);
      else if (act === 'faq-edit') { const item = currentFaqItems[Number(value)]; if (item) openEditFaqModal(item); }
      else if (act === 'faq-delete') deleteFaq(id);
      else if (act === 'day-off') toggleDayOff(value, Boolean(el.checked));
    });

    function escapeHtml(value) {
      return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function renderNotifList(items) {
      const isAr = currentLang === 'ar';
      const box = document.getElementById('notif-list');
      if (!box) return;
      if (!items.length) {
        box.innerHTML = '<div class="text-slate-400 py-4 text-center">' + (isAr ? 'لا توجد تنبيهات' : 'No notifications') + '</div>';
        return;
      }
      box.innerHTML = items.map(function (n) {
        const d = n.detail || {};
        const what = n.kind === 'booking'
          ? escapeHtml((n.patient_name || '') + ' · ' + (d.doctor || '') + ' · ' + String(d.start_at || '').replace('T', ' ').slice(0, 16))
          : escapeHtml(n.message || '');
        const when = new Date(n.created_at).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
        return '<div class="flex items-start justify-between gap-3 rounded-xl border border-slate-200 dark:border-slate-800 px-3 py-2 ' + (n.seen_at ? 'opacity-60' : '') + '">'
          + '<div class="min-w-0"><div class="flex items-center gap-2"><span class="px-2 py-0.5 rounded-full border text-[10px] font-black ' + notifKindClass(n.kind) + '">' + notifKindLabel(n.kind) + '</span>'
          + '<span class="font-mono text-[11px] text-slate-500" dir="ltr">' + escapeHtml(n.phone || '') + '</span></div>'
          + '<div class="mt-1 text-slate-700 dark:text-slate-300 break-words">' + what + '</div></div>'
          + '<div class="text-[10px] text-slate-400 whitespace-nowrap">' + escapeHtml(when) + '</div></div>';
      }).join('');
    }

    async function loadNotifications() {
      try {
        const res = await fetch('/api/portal/notifications');
        if (!res.ok) return;
        const data = await res.json();
        const unseen = data.unseen || { total: 0 };
        const badge = document.getElementById('notif-count');
        if (badge) {
          badge.textContent = String(unseen.total);
          badge.classList.toggle('hidden', unseen.total === 0);
        }
        renderNotifList(data.notifications || []);
        const stats = data.stats || {};
        const replies = document.getElementById('kpi-bot-replies');
        const skipped = document.getElementById('kpi-skipped');
        const isAr = currentLang === 'ar';
        if (replies) replies.textContent = String(stats.outbound_24h || 0);
        if (skipped) {
          const missed = stats.skipped_24h || 0;
          skipped.textContent = missed > 0
            ? (isAr ? missed + ' رسالة لم يرد عليها البوت' : missed + ' messages the bot did not answer')
            : (isAr ? 'كل رسائل المرضى تم الرد عليها' : 'Every patient message answered');
          skipped.className = 'text-[11px] font-medium ' + (missed > 0 ? 'text-rose-600 font-black' : 'text-emerald-600');
        }
      } catch (err) {
        /* the dashboard keeps working without the badge */
      }
    }

    function toggleNotifPanel() {
      const panel = document.getElementById('notif-panel');
      if (!panel) return;
      panel.classList.toggle('hidden');
      if (!panel.classList.contains('hidden')) loadNotifications();
    }

    async function markAllNotificationsSeen() {
      try {
        await fetch('/api/portal/notifications/seen', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
      } catch (err) {}
      await loadNotifications();
      await loadHandover();
    }

    function openChatFromHandover(btn) {
      openChatModal(btn.getAttribute('data-phone'), btn.getAttribute('data-name') || '');
    }

    /**
     * Today's usage for this clinic: turns and what they cost (2026-12-09). An owner setting a
     * subscription price needs this in front of them, not buried in a log. Values are written with
     * textContent, so nothing from the response reaches innerHTML.
     */
    async function loadUsage() {
      const el = document.getElementById('usage-line');
      if (!el) return;
      try {
        const res = await fetch('/api/portal/usage');
        if (!res.ok) return;
        const u = await res.json();
        const isAr = currentLang === 'ar';
        const turns = Number(u.turns || 0);
        const cost = Number(u.estimated_cost_usd || 0);
        el.textContent = isAr
          ? 'استخدام النهاردة: ' + turns + ' رد · التكلفة التقديرية: ' + cost.toFixed(2) + ' دولار'
          : "Today's usage: " + turns + ' replies · estimated cost: $' + cost.toFixed(2);
      } catch {
        /* usage is informational; never let it break the inbox */
      }
    }

    /**
     * How reminders actually went out (2026-12-09). WhatsApp only accepts a free-form message inside
     * the 24-hour window; outside it a reminder has to be an approved template, and a refused one is
     * worth showing to the owner instead of failing silently.
     */
    async function loadReminders() {
      const el = document.getElementById('reminders-line');
      if (!el) return;
      try {
        const res = await fetch('/api/portal/reminders');
        if (!res.ok) return;
        const data = await res.json();
        const rows = Array.isArray(data.reminders) ? data.reminders : [];
        let template = 0, text = 0, refused = 0, pending = 0, expired = 0;
        for (const r of rows) {
          if (r.delivery_mode === 'refused') refused++;
          else if (r.delivery_mode === 'expired') expired++;
          else if (r.delivery_mode === 'template') template++;
          else if (r.delivery_mode === 'text') text++;
          else if (r.status === 'pending') pending++;
        }
        const isAr = currentLang === 'ar';
        // "Expired" is not a refusal: retrying ran out of time before the appointment started.
        const expiredNote = expired > 0
          ? (isAr ? ' · ' + expired + ' منتهية' : ' · ' + expired + ' expired')
          : '';
        el.textContent = isAr
          ? 'التذكيرات: ' + template + ' بقالب معتمد · ' + text + ' رسالة عادية · ' + pending + ' مستنية · ' + refused + ' مرفوضة' + expiredNote
          : 'Reminders: ' + template + ' as template · ' + text + ' free-form · ' + pending + ' waiting · ' + refused + ' refused' + expiredNote;
        el.className = refused > 0
          ? 'text-[11px] text-rose-600 mt-1'
          : 'text-[11px] text-slate-500 mt-1';
      } catch {
        /* reminders are informational; never let this break the inbox */
      }
    }

    async function loadHandover() {
      const isAr = currentLang === 'ar';
      const box = document.getElementById('handover-list');
      if (!box) return;
      try {
        const res = await fetch('/api/portal/handover');
        if (!res.ok) { box.innerHTML = '<div class="text-center py-8 text-rose-600">' + (isAr ? 'تعذر تحميل القائمة' : 'Could not load the queue') + '</div>'; return; }
        const data = await res.json();
        const queue = data.queue || [];
        if (!queue.length) {
          box.innerHTML = '<div class="text-center py-8 text-emerald-600 font-bold">' + (isAr ? 'مفيش محادثات مستنية — كل الرسائل اترد عليها' : 'Nothing waiting — every message answered') + '</div>';
          return;
        }
        box.innerHTML = queue.map(function (q) {
          const left = q.minutes_left;
          const expired = left <= 0;
          const urgent = left > 0 && left <= 120;
          const windowText = expired
            ? (isAr ? 'مهلة الـ٢٤ ساعة انتهت — لازم رسالة جديدة من المريض' : '24h window closed — the patient must write first')
            : (isAr ? 'متبقي ' + Math.floor(left / 60) + ' س ' + (left % 60) + ' د في مهلة واتساب' : Math.floor(left / 60) + 'h ' + (left % 60) + 'm left in the WhatsApp window');
          const windowClass = expired ? 'bg-slate-100 text-slate-500 border-slate-300' : (urgent ? 'bg-rose-50 text-rose-700 border-rose-300 font-black' : 'bg-emerald-50 text-emerald-700 border-emerald-200');
          const action = q.needs === 'reply'
            ? (isAr ? 'المطلوب: رد على المريض' : 'Needed: reply to the patient')
            : (isAr ? 'المطلوب: راجع الرسالة ورد (البوت مردش)' : 'Needed: review the message and reply (the bot did not)');
          const botLine = q.bot_reply
            ? (isAr ? 'آخر رد للبوت: ' : 'Bot last said: ') + escapeHtml(q.bot_reply).slice(0, 220)
            : (isAr ? 'البوت لم يرد على هذه الرسالة' : 'The bot did not answer this message');
          return '<div class="p-4 flex flex-wrap items-start justify-between gap-3">'
            + '<div class="space-y-1 min-w-0 max-w-2xl">'
            + '<div class="font-mono text-[11px] text-slate-600 dark:text-slate-300" dir="ltr">' + escapeHtml(q.phone) + (q.name ? ' · ' + escapeHtml(q.name) : '') + '</div>'
            + '<div class="text-slate-800 dark:text-slate-200 font-bold break-words">' + escapeHtml(q.patient_message || '') + '</div>'
            + '<div class="text-[11px] text-slate-500 dark:text-slate-400 break-words">' + botLine + '</div>'
            + '<div class="text-[11px] font-bold text-amber-700 dark:text-amber-400">' + action + '</div>'
            + '</div>'
            + '<div class="flex flex-col items-end gap-2">'
            + '<span class="px-2.5 py-1 rounded-full border text-[10px] ' + windowClass + '">' + windowText + '</span>'
            + '<button data-phone="' + escapeHtml(q.phone) + '" data-name="' + escapeHtml(q.name || '') + '" onclick="openChatFromHandover(this)" class="px-3 py-1.5 rounded-xl bg-amber-400 hover:bg-amber-500 text-slate-950 text-xs font-black">' + (isAr ? 'فتح المحادثة والرد' : 'Open chat & reply') + '</button>'
            + '</div></div>';
        }).join('');
      } catch (err) {
        box.innerHTML = '<div class="text-center py-8 text-rose-600">' + (isAr ? 'تعذر تحميل القائمة' : 'Could not load the queue') + '</div>';
      }
    }

    function switchTabFromChecklist(btn) {
      switchTab(btn.getAttribute('data-tab'));
    }

    async function loadSkippedTurns() {
      const isAr = currentLang === 'ar';
      const box = document.getElementById('skipped-turns-banner');
      if (!box) return;
      try {
        const res = await fetch('/api/portal/overview');
        if (!res.ok) return;
        const data = await res.json();
        const info = data.skipped_turns || { count: 0, recent: [] };
        if (!info.count) { box.classList.add('hidden'); return; }
        box.classList.remove('hidden');
        const countEl = document.getElementById('skipped-turns-count');
        if (countEl) countEl.textContent = info.count;
        const msgEl = document.getElementById('skipped-turns-msg');
        const last = (info.recent || [])[info.recent.length - 1];
        if (msgEl) {
          // The journal masks the phone and keeps the message text only when the operator opted in
          // (SKIP_JOURNAL_TEXT=1), so neither may be assumed here (2026-12-11).
          const who = last ? last.phone : '';
          const what = last && last.text ? ' — ' + String(last.text).slice(0, 60) : '';
          const when = last ? String(last.at) : '';
          msgEl.textContent = isAr
            ? 'آخر رسالة: ' + who + what + ' (الوقت: ' + when + ')'
            : 'Latest: ' + who + what + ' at ' + when;
        }
      } catch (err) {
        /* the dashboard works without this banner */
      }
    }

    async function loadSetupChecklist() {
      const isAr = currentLang === 'ar';
      const box = document.getElementById('setup-checklist');
      if (!box) return;
      try {
        const res = await fetch('/api/portal/overview');
        if (!res.ok) return;
        const data = await res.json();
        const c = data.checklist || {};
        const steps = [
          { key: 'profile', label: isAr ? 'بيانات العيادة: الاسم والعنوان والتليفون' : 'Clinic profile: name, address, phone', tab: 'doctors' },
          { key: 'hours', label: isAr ? 'مواعيد العمل الأسبوعية' : 'Weekly working hours', tab: 'doctors' },
          { key: 'doctors', label: isAr ? 'إضافة طبيب واحد على الأقل' : 'At least one doctor', tab: 'doctors' },
          { key: 'services', label: isAr ? 'الخدمات وأسعار الكشف' : 'Services and visit prices', tab: 'doctors' },
          { key: 'faq', label: isAr ? 'أسئلة شائعة (التأمين، العنوان، الأسعار)' : 'FAQ answers (insurance, address, prices)', tab: 'knowledge' },
          { key: 'team', label: isAr ? 'حساب استقبال يتابع المحادثات' : 'A reception account for chats', tab: 'doctors' },
          { key: 'whatsapp', label: isAr ? 'ربط رقم واتساب العيادة' : 'Connect the clinic WhatsApp number', tab: 'channels' },
        ];
        const done = steps.filter(function (st) { return c[st.key]; }).length;
        if (done === steps.length) { box.classList.add('hidden'); return; }
        box.classList.remove('hidden');
        document.getElementById('setup-progress').textContent = done + '/' + steps.length;
        document.getElementById('setup-steps').innerHTML = steps.map(function (st) {
          const ok = !!c[st.key];
          const mark = ok
            ? '<span class="w-5 h-5 rounded-full bg-emerald-500 text-white flex items-center justify-center text-[11px] font-black">✓</span>'
            : '<span class="w-5 h-5 rounded-full border-2 border-slate-300 dark:border-slate-600"></span>';
          const action = ok
            ? ''
            : '<button data-tab="' + st.tab + '" onclick="switchTabFromChecklist(this)" class="px-2 py-1 rounded-lg bg-amber-400 hover:bg-amber-500 text-slate-950 text-[11px] font-black">' + (isAr ? 'افتح' : 'Open') + '</button>';
          return '<div class="flex items-center justify-between gap-2 rounded-xl border border-slate-200 dark:border-slate-800 px-3 py-2 ' + (ok ? 'opacity-70' : '') + '">'
            + '<div class="flex items-center gap-2 min-w-0">' + mark + '<span class="truncate ' + (ok ? 'line-through text-slate-400' : 'text-slate-700 dark:text-slate-200') + '">' + st.label + '</span></div>'
            + action + '</div>';
        }).join('');
      } catch (err) {
        /* the dashboard works without the checklist */
      }
    }

    async function openPatientRecord(phone) {
      const isAr = currentLang === 'ar';
      const modal = document.getElementById('patient-modal');
      const body = document.getElementById('patient-modal-body');
      document.getElementById('patient-modal-phone').textContent = phone;
      document.getElementById('patient-modal-name').textContent = isAr ? 'ملف المريض' : 'Patient record';
      body.innerHTML = isAr ? 'جاري التحميل...' : 'Loading...';
      modal.classList.remove('hidden');
      try {
        const res = await fetch('/api/portal/patients/' + encodeURIComponent(phone));
        if (!res.ok) { body.innerHTML = '<div class="text-rose-600">' + (isAr ? 'تعذر تحميل الملف' : 'Could not load the record') + '</div>'; return; }
        const data = await res.json();
        const p = data.patient || {};
        const appts = data.appointments || [];
        const conv = data.conversation || {};
        if (p.name) document.getElementById('patient-modal-name').textContent = p.name;
        const statusLabel = function (s) {
          const map = isAr
            ? { confirmed: 'مؤكد', cancelled: 'ملغي', pending: 'في الانتظار' }
            : { confirmed: 'Confirmed', cancelled: 'Cancelled', pending: 'Pending' };
          return map[s] || s;
        };
        const rows = appts.length
          ? appts.map(function (a) {
              return '<div class="flex items-center justify-between gap-2 rounded-xl border border-slate-200 dark:border-slate-800 px-3 py-2">'
                + '<div><div class="font-mono text-[11px] text-slate-600 dark:text-slate-300" dir="ltr">' + escapeHtml(String(a.start_at || '').replace('T', ' ').slice(0, 16)) + '</div>'
                + '<div class="text-[11px] text-slate-500">' + escapeHtml(a.doctor_name || '') + '</div></div>'
                + '<span class="px-2 py-0.5 rounded-full border text-[10px] font-bold ' + (a.status === 'cancelled' ? 'bg-rose-50 text-rose-700 border-rose-200' : 'bg-emerald-50 text-emerald-700 border-emerald-200') + '">' + statusLabel(a.status) + '</span>'
                + '</div>';
            }).join('')
          : '<div class="text-slate-400">' + (isAr ? 'مفيش حجوزات على الرقم ده' : 'No bookings on this number') + '</div>';
        body.innerHTML = '<div class="grid grid-cols-2 gap-2">'
          + '<div class="rounded-xl bg-slate-50 dark:bg-slate-800 px-3 py-2"><div class="text-[10px] text-slate-500">' + (isAr ? 'الاسم' : 'Name') + '</div><div class="font-bold">' + escapeHtml(p.name || (isAr ? 'غير معروف' : 'Unknown')) + '</div></div>'
          + '<div class="rounded-xl bg-slate-50 dark:bg-slate-800 px-3 py-2"><div class="text-[10px] text-slate-500">' + (isAr ? 'اللغة' : 'Language') + '</div><div class="font-bold">' + escapeHtml(p.language || '-') + '</div></div>'
          + '<div class="rounded-xl bg-slate-50 dark:bg-slate-800 px-3 py-2"><div class="text-[10px] text-slate-500">' + (isAr ? 'عدد الحجوزات' : 'Bookings') + '</div><div class="font-bold">' + appts.length + '</div></div>'
          + '<div class="rounded-xl bg-slate-50 dark:bg-slate-800 px-3 py-2"><div class="text-[10px] text-slate-500">' + (isAr ? 'المحادثة' : 'Chat') + '</div><div class="font-bold">' + (conv.takeover ? (isAr ? 'مع الموظف' : 'With staff') : (conv.state || '-')) + '</div></div>'
          + '</div>'
          + '<div class="pt-2 text-[11px] font-black text-slate-900 dark:text-white">' + (isAr ? 'الحجوزات' : 'Bookings') + '</div>'
          + '<div class="space-y-2">' + rows + '</div>'
          + '<button data-phone="' + escapeHtml(phone) + '" data-name="' + escapeHtml(p.name || '') + '" onclick="openChatFromPatient(this)" class="mt-2 px-3 py-2 rounded-xl bg-amber-400 hover:bg-amber-500 text-slate-950 text-xs font-black">' + (isAr ? 'فتح المحادثة' : 'Open chat') + '</button>';
      } catch (err) {
        body.innerHTML = '<div class="text-rose-600">' + (isAr ? 'تعذر تحميل الملف' : 'Could not load the record') + '</div>';
      }
    }

    function openChatFromPatient(btn) {
      openChatModal(btn.getAttribute('data-phone'), btn.getAttribute('data-name') || '');
    }

    function openPatientFromSearch(btn) {
      const box = document.getElementById('search-results');
      if (box) box.classList.add('hidden');
      openPatientRecord(btn.getAttribute('data-phone'));
    }

    let rescheduleId = null;
    async function openRescheduleModal(id, startAt) {
      const isAr = currentLang === 'ar';
      rescheduleId = id;
      document.getElementById('reschedule-current').textContent = String(startAt || '').replace('T', ' ').slice(0, 16);
      document.getElementById('reschedule-error').classList.add('hidden');
      document.getElementById('reschedule-date').value = String(startAt || '').slice(0, 10);
      document.getElementById('reschedule-modal').classList.remove('hidden');
      await loadRescheduleSlots();
    }

    async function loadRescheduleSlots() {
      const isAr = currentLang === 'ar';
      const box = document.getElementById('reschedule-slots');
      const date = document.getElementById('reschedule-date').value;
      if (!date || !rescheduleId) return;
      box.innerHTML = isAr ? 'جاري التحميل...' : 'Loading...';
      try {
        const res = await fetch('/api/portal/appointments/' + encodeURIComponent(rescheduleId) + '/slots?date=' + encodeURIComponent(date));
        const data = await res.json().catch(function () { return {}; });
        const slots = data.slots || [];
        if (!slots.length) {
          box.innerHTML = '<div class="col-span-3 text-slate-400 py-3">' + (isAr ? 'مفيش مواعيد فاضية في اليوم ده' : 'No free slots that day') + '</div>';
          return;
        }
        box.innerHTML = slots.map(function (s) {
          const label = String(s.start_at || '').slice(11, 16);
          return '<button data-slot="' + escapeHtml(s.start_at) + '" onclick="submitReschedule(this)" class="px-2 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-amber-50 dark:hover:bg-slate-700 font-mono text-[11px]">' + label + '</button>';
        }).join('');
      } catch (err) {
        box.innerHTML = '<div class="col-span-3 text-rose-600">' + (isAr ? 'تعذر تحميل المواعيد' : 'Could not load slots') + '</div>';
      }
    }

    async function submitReschedule(btn) {
      const isAr = currentLang === 'ar';
      const startAt = btn.getAttribute('data-slot');
      if (!rescheduleId || !startAt) return;
      btn.disabled = true;
      try {
        const res = await fetch('/api/portal/appointments/' + encodeURIComponent(rescheduleId) + '/reschedule', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ start_at: startAt }),
        });
        const data = await res.json().catch(function () { return {}; });
        if (!res.ok) {
          const err = document.getElementById('reschedule-error');
          err.textContent = data.error || (isAr ? 'تعذر تعديل الموعد' : 'Could not move the appointment');
          err.classList.remove('hidden');
          btn.disabled = false;
          return;
        }
        localStorage.setItem('llm_active_tab', window.currentActiveTab || 'appointments');
        localStorage.setItem('llm_appt_filter', currentDateFilter || 'today');
        location.reload();
      } catch (err) {
        btn.disabled = false;
        alert(isAr ? 'حدث خطأ في الاتصال' : 'Connection error');
      }
    }

    let searchTimer = null;
    function runSearch(value) {
      const box = document.getElementById('search-results');
      clearTimeout(searchTimer);
      const q = String(value || '').trim();
      if (q.length < 2) { box.classList.add('hidden'); box.innerHTML = ''; return; }
      searchTimer = setTimeout(async function () {
        const isAr = currentLang === 'ar';
        try {
          const res = await fetch('/api/portal/search?q=' + encodeURIComponent(q));
          const data = await res.json().catch(function () { return {}; });
          const patients = data.patients || [];
          const appts = data.appointments || [];
          if (!patients.length && !appts.length) {
            box.innerHTML = '<div class="p-3 text-slate-400">' + (isAr ? 'مفيش نتائج' : 'No results') + '</div>';
            box.classList.remove('hidden');
            return;
          }
          let html = '';
          if (patients.length) {
            html += '<div class="px-2 py-1 text-[10px] font-black text-slate-400">' + (isAr ? 'مرضى' : 'Patients') + '</div>';
            html += patients.map(function (p) {
              return '<button data-phone="' + escapeHtml(p.phone) + '" onclick="openPatientFromSearch(this)" class="w-full text-start px-2 py-1.5 rounded-lg hover:bg-amber-50 dark:hover:bg-slate-800 flex items-center justify-between gap-2">'
                + '<span class="font-bold">' + escapeHtml(p.name || (isAr ? 'بدون اسم' : 'No name')) + '</span>'
                + '<span class="font-mono text-[11px] text-slate-500" dir="ltr">' + escapeHtml(p.phone) + '</span></button>';
            }).join('');
          }
          if (appts.length) {
            html += '<div class="px-2 py-1 mt-1 text-[10px] font-black text-slate-400">' + (isAr ? 'حجوزات' : 'Bookings') + '</div>';
            html += appts.map(function (a) {
              return '<div class="px-2 py-1.5 rounded-lg flex items-center justify-between gap-2">'
                + '<span class="font-bold">' + escapeHtml(a.name || '') + '</span>'
                + '<span class="font-mono text-[11px] text-slate-500" dir="ltr">' + escapeHtml(String(a.start_at || '').replace('T', ' ').slice(0, 16)) + '</span></div>';
            }).join('');
          }
          box.innerHTML = html;
          box.classList.remove('hidden');
        } catch (err) {
          box.classList.add('hidden');
        }
      }, 300);
    }

    async function loadKnowledgeBase() {
      const isAr = currentLang === 'ar';
      try {
        const res = await fetch('/api/portal/knowledge-base?clinic_id=' + currentClinicId);
        const data = await res.json();
        const items = data.items || [];
        const container = document.getElementById('knowledge-list');
        if (items.length === 0) {
          container.innerHTML = '<div class="text-center text-slate-400 py-8">' + (isAr ? 'لا توجد أسئلة مسجلة حتى الآن' : 'No FAQ entries recorded yet') + '</div>';
          return;
        }
        currentFaqItems = items;
        container.innerHTML = items.map(function (item, idx) { return \`
          <div class="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-2 relative shadow-sm">
            <div class="flex items-start justify-between">
              <div>
                <h4 class="font-bold text-slate-900 dark:text-white text-xs">\${escapeHtml(item.question_key)}</h4>
                <div class="text-[11px] text-slate-500 mt-0.5">
                  <strong>\${isAr ? 'الكلمات المفتاحية:' : 'Keywords:'}</strong> <span class="font-mono text-slate-700 dark:text-slate-300">\${escapeHtml(Array.isArray(item.keywords) ? item.keywords.join('، ') : (item.keywords || ''))}</span>
                </div>
              </div>
              <div class="flex items-center gap-1">
                <button data-act="faq-edit" data-value="\${idx}" class="p-1.5 text-slate-400 hover:text-amber-600 transition" title="\${isAr ? 'تعديل' : 'Edit'}">&#9998;</button>
                <button data-act="faq-delete" data-id="\${escapeHtml(item.id)}" class="p-1.5 text-slate-400 hover:text-rose-600 transition" title="\${isAr ? 'حذف' : 'Delete'}">${icons.trash}</button>
              </div>
            </div>
            <p class="text-xs text-slate-600 dark:text-slate-300 pt-1 border-t border-slate-100 dark:border-slate-800/60 leading-relaxed">\${escapeHtml(item.answer || item.answer_text || "")}</p>
          </div>
        \`; }).join('');
      } catch (e) {
        console.error('Failed to load KB:', e);
      }
    }

    function openAddFaqModal() {
      const idEl = document.getElementById('faq-id');
      if (idEl) idEl.value = '';
      const t = document.getElementById('faq-modal-title');
      if (t) t.textContent = currentLang === 'ar' ? 'إضافة سؤال وجواب لقاعدة المعرفة' : 'Add Question & Answer to Knowledge Base';
      document.getElementById('faq-title').value = '';
      document.getElementById('faq-keywords').value = '';
      document.getElementById('faq-answer').value = '';
      document.getElementById('add-faq-modal').classList.remove('hidden');
    }

    function openEditFaqModal(item) {
      const idEl = document.getElementById('faq-id');
      if (idEl) idEl.value = item.id || '';
      const t = document.getElementById('faq-modal-title');
      if (t) t.textContent = currentLang === 'ar' ? 'تعديل سؤال وجواب' : 'Edit Question & Answer';
      document.getElementById('faq-title').value = item.question_key || '';
      document.getElementById('faq-keywords').value = Array.isArray(item.keywords) ? item.keywords.join('، ') : (item.keywords || '');
      document.getElementById('faq-answer').value = item.answer || item.answer_text || '';
      document.getElementById('add-faq-modal').classList.remove('hidden');
    }
    function closeAddFaqModal() { document.getElementById('add-faq-modal').classList.add('hidden'); }

    async function submitAddFaq(e) {
      e.preventDefault();
      const isAr = currentLang === 'ar';
      const question_key = document.getElementById('faq-title').value.trim();
      const keywords = document.getElementById('faq-keywords').value.trim();
      const answer_text = document.getElementById('faq-answer').value.trim();
      const editingId = document.getElementById('faq-id').value || undefined;

      try {
        const res = await fetch('/api/portal/knowledge-base', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clinic_id: currentClinicId, id: editingId, question_key, keywords, answer: answer_text })
        });
        if (res.ok) {
          closeAddFaqModal();
          document.getElementById('faq-id').value = '';
          e.target.reset?.();
          await loadKnowledgeBase();
        } else {
          alert(isAr ? 'فشل في حفظ السؤال' : 'Failed to save question');
        }
      } catch {
        alert(isAr ? 'حدث خطأ أثناء الحفظ' : 'Error saving question');
      }
    }

    async function deleteFaq(id) {
      const isAr = currentLang === 'ar';
      if (!confirm(isAr ? 'هل أنت متأكد من حذف هذا السؤال؟' : 'Are you sure you want to delete this FAQ?')) return;
      try {
        const res = await fetch('/api/portal/knowledge-base/' + id + '?clinic_id=' + currentClinicId, { method: 'DELETE' });
        if (res.ok) await loadKnowledgeBase();
      } catch {
        alert(isAr ? 'فشل في حذف السؤال' : 'Failed to delete question');
      }
    }

    function renderQrCode(qrText) {
      const target = document.getElementById('qrcode-canvas');
      if (!target) return;
      target.innerHTML = '';
      if (typeof QRCode !== 'undefined') {
        new QRCode(target, {
          text: qrText,
          width: 190,
          height: 190,
          colorDark: '#0F172A',
          colorLight: '#FFFFFF',
          correctLevel: QRCode.CorrectLevel.M,
        });
      } else {
        target.innerHTML = '<div class="p-3 text-xs font-mono text-slate-800 break-all">' + qrText + '</div>';
      }
    }

    async function loadWhatsAppStatus() {
      const isAr = currentLang === 'ar';
      const container = document.getElementById('qr-container');
      container.innerHTML = '<div class="text-slate-400 text-xs py-6">' + (isAr ? 'جاري فحص حالة واتساب...' : 'Checking WhatsApp status...') + '</div>';
      try {
        const res = await fetch('/api/portal/channels/status');
        const data = await res.json();
        if (data.connected) {
          container.innerHTML = \`
            <div class="space-y-3 text-center py-4">
              <div class="w-12 h-12 rounded-full bg-emerald-50 text-emerald-600 border border-emerald-200 flex items-center justify-center mx-auto shadow-sm">${icons.checkCircle}</div>
              <div>
                <div class="text-xs font-bold text-emerald-700">\${isAr ? 'الواتساب متصل ويعمل بنجاح' : 'WhatsApp Connected & Active'}</div>
                <div class="text-xs text-slate-700 font-mono mt-1" dir="ltr">\${data.phone ? '+' + data.phone : (isAr ? 'رقم متصل' : 'Connected Number')}\${data.pushname ? ' (' + data.pushname + ')' : ''}</div>
                <div class="text-[11px] text-slate-500 mt-1">\${isAr ? 'المساعد الذكي نشط وجاهز للرد على استفسارات المرضى وتأكيد الحجوزات' : 'AI Assistant is live and ready to handle patient inquiries and bookings'}</div>
              </div>
              <div class="pt-2">
                <button onclick="disconnectWhatsApp()" class="px-4 py-1.5 rounded-xl text-xs font-bold bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 transition">
                  \${isAr ? 'قطع الاتصال والتبديل لرقم آخر' : 'Disconnect & Switch Number'}
                </button>
              </div>
            </div>
          \`;
        } else if (data.hasQr && data.qr) {
          container.innerHTML = \`
            <div class="space-y-3 text-center py-2">
              <div id="qrcode-canvas" class="p-3 bg-white rounded-2xl mx-auto inline-block shadow-md border border-slate-200"></div>
              <div class="text-xs text-slate-900 font-bold">\${isAr ? 'امسح الرمز من تطبيق واتساب بهاتفك' : 'Scan code with WhatsApp on your phone'}</div>
              <div class="text-[11px] text-slate-500">\${isAr ? 'الإعدادات > الأجهزة المرتبطة > ربط جهاز' : 'Settings > Linked Devices > Link a Device'}</div>
              <button onclick="loadWhatsAppStatus()" class="px-3 py-1 bg-amber-50 hover:bg-amber-100 text-amber-800 rounded-xl text-[11px] font-bold transition border border-amber-200">
                \${isAr ? 'تحديث الرمز' : 'Refresh QR'}
              </button>
            </div>
          \`;
          renderQrCode(data.qr);
        } else {
          container.innerHTML = \`
            <div class="space-y-2 text-center py-4">
              <div class="text-xs text-slate-500">\${isAr ? 'الواتساب غير متصل حالياً. شغّل بوابة واتساب ثم اضغط إعادة المحاولة' : 'WhatsApp is not connected. Start the WhatsApp gateway, then retry'}</div>
              <button onclick="loadWhatsAppStatus()" class="px-3 py-1.5 bg-amber-400 hover:bg-amber-500 text-slate-950 rounded-xl text-xs font-black transition">
                \${isAr ? 'إعادة المحاولة' : 'Retry'}
              </button>
            </div>
          \`;
        }
      } catch {
        container.innerHTML = '<div class="text-xs text-rose-600 py-6 font-semibold">' + (isAr ? 'تعذر الاتصال بخدمة واتساب' : 'Failed to connect to WhatsApp service') + '</div>';
      }
    }

    async function disconnectWhatsApp() {
      const isAr = currentLang === 'ar';
      if (!confirm(isAr ? 'هل تريد بالتأكيد قطع الاتصال بالرقم الحالي وإعادة إظهار رمز QR لربط رقم جديد؟' : 'Are you sure you want to disconnect WhatsApp and scan a new QR code?')) return;
      const container = document.getElementById('qr-container');
      container.innerHTML = '<div class="text-slate-400 text-xs py-6">' + (isAr ? 'جاري قطع الاتصال وتوليد رمز ربط جديد...' : 'Disconnecting & generating new QR code...') + '</div>';
      try {
        await fetch('/api/portal/channels/disconnect', { method: 'POST' });
        setTimeout(loadWhatsAppStatus, 2500);
      } catch {
        alert(isAr ? 'حدث خطأ أثناء قطع الاتصال' : 'Error disconnecting WhatsApp');
        loadWhatsAppStatus();
      }
    }

    function addDoctorRow() {
      const isAr = currentLang === 'ar';
      const container = document.getElementById('doctors-list');
      const div = document.createElement('div');
      div.className = 'doctor-item rounded-2xl border border-slate-200 dark:border-slate-800 p-3 space-y-2';
      const days = [['sat', 'س'], ['sun', 'ح'], ['mon', 'ن'], ['tue', 'ث'], ['wed', 'ر'], ['thu', 'خ'], ['fri', 'ج']];
      div.innerHTML =
        '<div class="flex items-center gap-3">' +
          '<input type="text" placeholder="' + (isAr ? 'اسم الطبيب' : 'Doctor Name') + '" class="doc-name px-4 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 flex-1">' +
          '<input type="text" placeholder="' + (isAr ? 'التخصص' : 'Specialty') + '" class="doc-spec px-4 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 flex-1">' +
          '<button onclick="this.closest(&apos;.doctor-item&apos;).remove()" class="p-2.5 bg-rose-50 hover:bg-rose-100 text-rose-600 rounded-xl transition border border-rose-200">' + (isAr ? 'حذف' : 'Delete') + '</button>' +
        '</div>' +
        '<div class="doc-schedule flex flex-wrap items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300">' +
          '<span class="font-bold">' + (isAr ? 'ساعات الطبيب:' : 'Doctor hours:') + '</span>' +
          '<input type="time" class="doc-start px-2 py-1 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg font-mono">' +
          '<span>' + (isAr ? 'إلى' : 'to') + '</span>' +
          '<input type="time" class="doc-end px-2 py-1 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg font-mono">' +
          '<span class="text-slate-400">' + (isAr ? '(فارغ = ساعات العيادة)' : '(empty = clinic hours)') + '</span>' +
          '<span class="font-bold ms-2">' + (isAr ? 'مدة الكشف:' : 'Slot:') + '</span>' +
          '<select class="doc-slot px-2 py-1 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"><option value="">' + (isAr ? 'حسب العيادة' : 'Clinic default') + '</option><option value="15">15</option><option value="20">20</option><option value="30">30</option><option value="45">45</option><option value="60">60</option></select>' +
          '<span class="font-bold ms-2">' + (isAr ? 'إجازة:' : 'Off:') + '</span>' +
          days.map(function (d) { return '<label class="flex items-center gap-0.5"><input type="checkbox" class="doc-off" data-day="' + d[0] + '"><span>' + d[1] + '</span></label>'; }).join('') +
        '</div>';
      container.appendChild(div);
    }

    function addBreakRow() {
      const isAr = currentLang === 'ar';
      const list = document.getElementById('breaks-list');
      if (!list) return;
      const div = document.createElement('div');
      div.className = 'flex items-center gap-2 break-row';
      const days = [['', isAr ? 'كل الأيام' : 'Every day'], ['sat', 'السبت'], ['sun', 'الأحد'], ['mon', 'الاثنين'], ['tue', 'الثلاثاء'], ['wed', 'الأربعاء'], ['thu', 'الخميس'], ['fri', 'الجمعة']];
      div.innerHTML =
        '<select class="brk-day px-2 py-1.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px]">' +
          days.map(function (d) { return '<option value="' + d[0] + '">' + d[1] + '</option>'; }).join('') +
        '</select>' +
        '<input type="time" class="brk-start px-2 py-1.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px] font-mono" value="13:00">' +
        '<span class="text-[11px] text-slate-400">' + (isAr ? 'إلى' : 'to') + '</span>' +
        '<input type="time" class="brk-end px-2 py-1.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px] font-mono" value="13:30">' +
        '<button onclick="this.closest(&apos;.break-row&apos;).remove()" class="p-1.5 bg-rose-50 text-rose-600 rounded-lg border border-rose-200 text-[11px]">' + (isAr ? 'حذف' : 'Delete') + '</button>';
      list.appendChild(div);
    }

    function addHolidayRow() {
      const isAr = currentLang === 'ar';
      const list = document.getElementById('holidays-list');
      if (!list) return;
      const div = document.createElement('div');
      div.className = 'flex items-center gap-2 holiday-row';
      div.innerHTML =
        '<input type="date" class="hol-date px-2 py-1.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px] font-mono">' +
        '<input type="text" class="hol-reason px-2 py-1.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px] flex-1" placeholder="' + (isAr ? 'السبب (اختياري)' : 'Reason (optional)') + '">' +
        '<button onclick="this.closest(&apos;.holiday-row&apos;).remove()" class="p-1.5 bg-rose-50 text-rose-600 rounded-lg border border-rose-200 text-[11px]">' + (isAr ? 'حذف' : 'Delete') + '</button>';
      list.appendChild(div);
    }

    function addPriceRow() {
      const isAr = currentLang === 'ar';
      const container = document.getElementById('prices-list');
      const div = document.createElement('div');
      div.className = 'flex items-center gap-3 price-item';
      div.innerHTML = \`
        <input type="text" placeholder="\${isAr ? 'الخدمة' : 'Service'}" class="price-srv px-4 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 flex-1">
        <input type="text" placeholder="\${isAr ? 'الاسم بالإنجليزي (اختياري)' : 'English name (optional)'}" class="price-srv-en px-4 py-2.5 bg-slate-50 dark:bg-slate-900 border border-amber-300 dark:border-amber-700/60 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 flex-1">
        <input type="number" placeholder="\${isAr ? 'السعر' : 'Price'}" class="price-val px-4 py-2.5 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-xl text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 w-32 font-mono">
        <span class="text-xs text-slate-500 font-bold">\${isAr ? 'ج.م' : 'EGP'}</span>
        <button onclick="this.parentElement.remove()" class="p-2.5 bg-rose-50 hover:bg-rose-100 text-rose-600 rounded-xl transition border border-rose-200">\${isAr ? 'حذف' : 'Delete'}</button>
      \`;
      container.appendChild(div);
    }

    function toggleDayOff(dayKey, isOff) {
      const start = document.getElementById('wh-start-' + dayKey);
      const end = document.getElementById('wh-end-' + dayKey);
      if (start) start.disabled = isOff;
      if (end) end.disabled = isOff;
      const labelSpan = document.querySelector('#wh-off-' + dayKey + ' ~ span');
      if (labelSpan) {
        labelSpan.className = isOff ? 'text-rose-600 font-bold' : '';
      }
    }

    async function saveClinicSettings() {
      const isAr = currentLang === 'ar';
      const btn = document.getElementById('save-settings-btn');
      btn.disabled = true;
      btn.textContent = isAr ? 'جاري الحفظ...' : 'Saving...';

      const name = document.getElementById('clinic-name-input')?.value.trim() || undefined;
      const address = document.getElementById('clinic-address-input')?.value.trim() || undefined;
      const phone = document.getElementById('clinic-phone-input')?.value.trim() || undefined;

      const doctors = Array.from(document.querySelectorAll('.doctor-item')).map(el => {
        const doc = {
          name: el.querySelector('.doc-name').value.trim(),
          specialty: el.querySelector('.doc-spec').value.trim()
        };
        const ds = el.querySelector('.doc-start')?.value;
        const de = el.querySelector('.doc-end')?.value;
        if (ds && de) doc.working_hours = [[ds, de]];
        const dsm = el.querySelector('.doc-slot')?.value;
        if (dsm) doc.slot_minutes = Number(dsm);
        const offs = Array.from(el.querySelectorAll('.doc-off')).filter(c => c.checked).map(c => c.dataset.day);
        doc.days_off = offs;
        return doc;
      }).filter(d => d.name);

      const breaks = Array.from(document.querySelectorAll('.break-row')).map(el => {
        const day = el.querySelector('.brk-day')?.value || '';
        const b = { start: el.querySelector('.brk-start')?.value, end: el.querySelector('.brk-end')?.value };
        if (day) b.days = [day];
        return b;
      }).filter(b => b.start && b.end && b.start < b.end);

      const holidays = Array.from(document.querySelectorAll('.holiday-row')).map(el => {
        const h = { date: el.querySelector('.hol-date')?.value };
        const reason = el.querySelector('.hol-reason')?.value.trim();
        if (reason) h.reason = reason;
        return h;
      }).filter(h => h.date);

      const tz = document.getElementById('clinic-tz-select')?.value || undefined;
      const min_lead_minutes = Number(document.getElementById('min-lead-input')?.value ?? 0) || 0;
      const booking_horizon_days = Number(document.getElementById('horizon-input')?.value ?? 0) || 0;
      const queue_mode = Number(document.getElementById('queue-mode-select')?.value ?? 0) || 0;

      const price_list = Array.from(document.querySelectorAll('.price-item')).map(el => {
        const english = el.querySelector('.price-srv-en')?.value.trim();
        return {
          service: el.querySelector('.price-srv').value.trim(),
          ...(english ? { service_en: english } : {}),
          price: Number(el.querySelector('.price-val').value) || 0,
          currency: 'EGP'
        };
      }).filter(p => p.service);

      const working_hours = {};
      ['sat', 'sun', 'mon', 'tue', 'wed', 'thu', 'fri'].forEach(d => {
        const isOff = document.getElementById('wh-off-' + d)?.checked;
        if (isOff) {
          working_hours[d] = [];
        } else {
          const start = document.getElementById('wh-start-' + d)?.value || "09:00";
          const end = document.getElementById('wh-end-' + d)?.value || "22:00";
          working_hours[d] = [[start, end]];
        }
      });

      const slot_minutes = Number(document.getElementById('slot-minutes-select')?.value) || 20;

      try {
        const res = await fetch('/api/portal/clinic/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clinic_id: currentClinicId, name, address, phone, doctors, price_list, working_hours, slot_minutes, breaks, holidays, tz, min_lead_minutes, booking_horizon_days, queue_mode })
        });
        if (res.ok) {
          alert(isAr ? 'تم حفظ التغييرات وتحديث مواعيد العمل بنجاح' : 'Settings and working hours saved successfully');
          location.reload();
        } else {
          const body = await res.json().catch(() => null);
          alert(body && body.error ? body.error : (isAr ? 'فشل في حفظ الإعدادات' : 'Failed to save settings'));
        }
      } catch {
        alert(isAr ? 'حدث خطأ أثناء الحفظ' : 'Error saving settings');
      } finally {
        btn.disabled = false;
        btn.textContent = isAr ? 'حفظ التغييرات فوراً' : 'Save Changes Now';
      }
    }

    function toggleSidebar() {
      const bar = document.getElementById('app-sidebar');
      const backdrop = document.getElementById('sidebar-backdrop');
      if (!bar) return;
      const open = bar.classList.toggle('sidebar-open');
      if (backdrop) backdrop.classList.toggle('show', open);
    }
    function closeSidebar() {
      const bar = document.getElementById('app-sidebar');
      const backdrop = document.getElementById('sidebar-backdrop');
      if (bar) bar.classList.remove('sidebar-open');
      if (backdrop) backdrop.classList.remove('show');
    }
    // Picking a section on a phone closes the drawer so the section is visible.
    document.addEventListener('DOMContentLoaded', () => {
      const nav = document.querySelector('#app-sidebar nav');
      if (nav) nav.addEventListener('click', () => { if (window.innerWidth <= 767) closeSidebar(); });
    });
    window.addEventListener('resize', () => { if (window.innerWidth > 767) closeSidebar(); });

    function openManualBookingModal() { document.getElementById('manual-booking-modal').classList.remove('hidden'); }
    function closeManualBookingModal() { document.getElementById('manual-booking-modal').classList.add('hidden'); }

    async function submitManualBooking(e) {
      e.preventDefault();
      const isAr = currentLang === 'ar';
      const payload = {
        clinic_id: currentClinicId,
        name: document.getElementById('mb-name').value.trim(),
        phone: document.getElementById('mb-phone').value.trim(),
        doctor_name: document.getElementById('mb-doctor').value,
        start_at: document.getElementById('mb-start').value,
      };
      try {
        const res = await fetch('/api/portal/appointments/manual', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const d = await res.json();
        if (d.ok) {
          location.reload();
        } else {
          alert((isAr ? 'خطأ: ' : 'Error: ') + (d.error || (isAr ? 'تعذر إضافة الموعد' : 'Could not add appointment')));
        }
      } catch {
        alert(isAr ? 'خطأ في الاتصال' : 'Connection error');
      }
    }

    function handleLogout() {
      // Server-side logout (review L7): clearing the cookie is what actually ends the session.
      fetch('/api/portal/auth/logout', { method: 'POST' }).catch(function () {});
      localStorage.removeItem('portal_token');
      localStorage.removeItem('portal_user');
      localStorage.removeItem('portal_clinic');
      window.location.href = '/login';
    }

    function initTheme() {
      const theme = localStorage.getItem('theme') || 'light';
      if (theme === 'dark') {
        document.documentElement.classList.add('dark');
        document.getElementById('theme-icon-sun')?.classList.remove('hidden');
        document.getElementById('theme-icon-moon')?.classList.add('hidden');
      } else {
        document.documentElement.classList.remove('dark');
        document.getElementById('theme-icon-sun')?.classList.add('hidden');
        document.getElementById('theme-icon-moon')?.classList.remove('hidden');
      }
    }

    function toggleTheme() {
      const isDark = document.documentElement.classList.contains('dark');
      if (isDark) {
        document.documentElement.classList.remove('dark');
        localStorage.setItem('theme', 'light');
        document.getElementById('theme-icon-sun')?.classList.add('hidden');
        document.getElementById('theme-icon-moon')?.classList.remove('hidden');
      } else {
        document.documentElement.classList.add('dark');
        localStorage.setItem('theme', 'dark');
        document.getElementById('theme-icon-sun')?.classList.remove('hidden');
        document.getElementById('theme-icon-moon')?.classList.add('hidden');
      }
    }

    // Check user info from token
    const storedUser = localStorage.getItem('portal_user');
    if (storedUser) {
      try {
        const u = JSON.parse(storedUser);
        if (u.email) document.getElementById('user-email-display').textContent = u.email;
      } catch (e) {}
    }

    initTheme();

    window.switchTab = switchTab;

    // Auto-detect tab from URL path or stored preference
    const currentPath = window.location.pathname;
    const tabParam = urlParams.get('tab') || localStorage.getItem('llm_active_tab');
    if (currentPath.includes('/doctors-services') || tabParam === 'doctors') {
      switchTab('doctors');
    } else if (currentPath.includes('/inbox') || tabParam === 'inbox') {
      switchTab('inbox');
    } else if (currentPath.includes('/knowledge-base') || tabParam === 'knowledge') {
      switchTab('knowledge');
    } else if (currentPath.includes('/channels') || tabParam === 'channels') {
      switchTab('channels');
    } else if (currentPath.includes('/analytics') || tabParam === 'analytics') {
      switchTab('analytics');
    } else {
      switchTab('appointments');
    }

    // Restore active appointment filter (Never kicks admin back to today on actions)
    const initialFilter = urlParams.get('filter') || localStorage.getItem('llm_appt_filter') || 'today';
    const initialCustomDate = urlParams.get('date') || localStorage.getItem('llm_appt_custom_date') || '';
    setDateFilter(initialFilter, initialCustomDate);
    loadWhatsAppStatus();
    checkUrgentEscalations();
    setInterval(checkUrgentEscalations, 8000);
    loadNotifications();
    setInterval(loadNotifications, 60000);
    loadSetupChecklist();
    loadSkippedTurns();
  </script>
</body>
</html>`;
}

