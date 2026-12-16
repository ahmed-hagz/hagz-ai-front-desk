import { APP_NAME, APP_SLOGAN, APP_SLOGAN_EN, APP_SHORT_NAME, APP_ENGLISH_NAME } from "./brand.js";
import { icons } from "./icons.js";
import { t, type SupportedLanguage } from "@ai-front-desk/contracts";

/**
 * Modern Standalone Login & Signup Page (White & Modern Amber/Yellow Aesthetic)
 * Stripe / Linear / Raycast quality with high readability and warm energy.
 * Full bilingual support (Arabic Cairo & English Inter) with RTL/LTR parity.
 */
export function renderLoginPageHtml(
  lang: SupportedLanguage = "ar",
  opts: { signupAllowed?: boolean } = {},
): string {
  const isAr = lang === "ar";
  // Self-serve signup is off by default (ALLOW_SELF_SERVE_SIGNUP). A form whose submit is
  // refused reads as a broken product, so the page says why instead of offering the form.
  const signupAllowed = opts.signupAllowed !== false;
  const dir = isAr ? "rtl" : "ltr";
  const brandName = isAr ? "حجز" : "Hagz";
  const brandBadge = isAr ? "HAGZ" : "PORTAL";
  const brandSlogan = isAr ? APP_SLOGAN : APP_SLOGAN_EN;
  const brandCopyright = isAr ? `&copy; 2026 ${APP_SHORT_NAME} — جميع الحقوق محفوظة` : `&copy; 2026 ${APP_ENGLISH_NAME} — All rights reserved`;

  return `<!DOCTYPE html>
<html lang="${lang}" dir="${dir}" class="light">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%23F59E0B'/%3E%3Cpath d='M16 8v16M8 16h16' stroke='white' stroke-width='4' stroke-linecap='round'/%3E%3C/svg%3E">
  <title>${isAr ? "تسجيل الدخول للعيادة" : "Clinic Sign In"} | ${isAr ? APP_NAME : APP_ENGLISH_NAME}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Cairo:wght@400;500;600;700;800;900&family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
  <script src="/tailwind.min.js"></script>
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
              400: '#FBBF24',
              500: '#F59E0B',
              600: '#D97706',
              700: '#B45309',
              800: '#92400E',
              900: '#78350F',
            },
            slate: {
              850: '#151F32',
              900: '#0F172A',
              950: '#090D16',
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
    body {
      background-color: #F8FAFC;
      background-image: radial-gradient(rgba(148, 163, 184, 0.18) 1.2px, transparent 1.2px);
      background-size: 24px 24px;
    }
    .card-shadow {
      box-shadow: 
        0 20px 45px -12px rgba(245, 158, 11, 0.08), 
        0 8px 24px -4px rgba(15, 23, 42, 0.05),
        0 0 0 1px rgba(226, 232, 240, 0.9);
    }
  </style>
</head>
<body class="text-slate-900 min-h-screen flex items-center justify-center selection:bg-amber-400 selection:text-slate-950 overflow-x-hidden p-4 sm:p-8 lg:p-12 relative">

  <!-- Floating Language Switcher -->
  <div class="fixed top-4 end-4 z-50">
    <button id="auth-lang-btn" onclick="toggleAuthLanguage()" class="flex items-center gap-2 px-4 py-2 text-xs font-bold rounded-2xl border border-slate-200 bg-white/95 backdrop-blur-sm hover:bg-white text-slate-800 shadow-sm cursor-pointer transition hover:scale-105 active:scale-95" title="Switch Language / تغيير اللغة">
      <span class="text-sm">🌐</span>
      <span id="auth-lang-label" class="font-extrabold text-amber-700">${isAr ? "English" : "العربية"}</span>
    </button>
  </div>

  <!-- Main Unified Layout Container -->
  <div class="w-full max-w-6xl flex flex-col lg:flex-row items-center justify-between gap-10 lg:gap-16 z-10 my-auto">

    <!-- ============================================== -->
    <!-- 1. FLOATING LOGIN CARD (Pure White)            -->
    <!-- ============================================== -->
    <div class="w-full max-w-[440px] bg-white rounded-3xl p-8 sm:p-10 card-shadow space-y-6 relative overflow-hidden flex-shrink-0 min-h-[670px] flex flex-col justify-between">
      
      <!-- Top Warm Amber Accent Line -->
      <div class="absolute top-0 inset-x-0 h-1.5 bg-gradient-to-r from-amber-400 via-yellow-400 to-amber-500"></div>

      <!-- Brand Header -->
      <div class="text-center space-y-2.5 pt-1">
        <div class="w-14 h-14 bg-amber-50 border border-amber-200/80 rounded-2xl mx-auto flex items-center justify-center text-amber-500 shadow-sm shadow-amber-200/50">
          ${icons.hagzLogo || icons.hospital}
        </div>
        <div>
          <h1 class="text-2xl font-black text-slate-900 tracking-tight flex items-center justify-center gap-2">
            <span>${brandName}</span>
            <span class="text-xs px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 font-bold border border-amber-300/80 font-mono">${brandBadge}</span>
          </h1>
          <p class="text-xs text-slate-500 font-medium mt-1 leading-relaxed">${brandSlogan}</p>
        </div>
      </div>

      <!-- Tab Buttons: Login / Signup -->
      <div class="grid ${signupAllowed ? "grid-cols-2" : "grid-cols-1"} p-1.5 bg-slate-100/90 border border-slate-200 rounded-2xl">
        <button id="tab-btn-login" onclick="switchAuthTab('login')" class="py-2.5 text-xs font-bold rounded-xl transition bg-amber-400 text-slate-950 shadow-sm flex items-center justify-center gap-1.5 cursor-pointer">
          <span>${isAr ? "تسجيل الدخول" : "Sign In"}</span>
        </button>
        ${signupAllowed ? `<button id="tab-btn-signup" onclick="switchAuthTab('signup')" class="py-2.5 text-xs font-bold rounded-xl transition text-slate-600 hover:text-slate-900 flex items-center justify-center gap-1.5 cursor-pointer">
          <span>${isAr ? "عيادة جديدة" : "New Clinic"}</span>
        </button>` : ""}
      </div>

      ${signupAllowed ? "" : `<div class="p-4 bg-amber-50 border border-amber-200 rounded-2xl text-xs text-amber-900 leading-relaxed text-center font-medium">
        ${isAr
          ? "التسجيل مفتوح للمشغّل فقط. اطلب من مشغّل النظام إنشاء عيادتك، أو سجّل الدخول لو عندك حساب بالفعل."
          : "Signup is operator-only. Ask the system operator to create your clinic, or sign in if you already have an account."}
      </div>`}

      <!-- Error Banner -->
      <div id="auth-error-banner" class="hidden p-3.5 bg-rose-50 border border-rose-200 rounded-2xl text-xs text-rose-700 text-center font-medium"></div>

      <!-- 1. LOGIN FORM -->
      <form id="login-form" onsubmit="handleLogin(event)" class="space-y-4">
        <div class="space-y-1.5">
          <label class="block text-xs font-bold text-slate-700">${isAr ? "البريد الإلكتروني" : "Email Address"}</label>
          <div class="relative">
            <div class="absolute inset-y-0 ${isAr ? "right-0 pr-3.5" : "left-0 pl-3.5"} flex items-center pointer-events-none text-slate-400">
              ${icons.mail}
            </div>
            <input type="email" id="login-email" required placeholder="doctor@clinic.com" class="w-full ${isAr ? "pr-10 pl-4" : "pl-10 pr-4"} py-3 bg-slate-50/70 border border-slate-200 rounded-2xl text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20 focus:bg-white font-mono transition">
          </div>
        </div>

        <div class="space-y-1.5">
          <div class="flex items-center justify-between">
            <label class="block text-xs font-bold text-slate-700">${isAr ? "كلمة المرور" : "Password"}</label>
            <a href="#" onclick="alert('${isAr ? "لإعادة تعيين كلمة المرور، يرجى التواصل مع إدارة العيادة" : "To reset your password, please contact clinic administration."}'); return false;" class="text-[11px] text-amber-700 hover:underline font-semibold">${isAr ? "نسيت كلمة المرور؟" : "Forgot Password?"}</a>
          </div>
          <div class="relative">
            <div class="absolute inset-y-0 ${isAr ? "right-0 pr-3.5" : "left-0 pl-3.5"} flex items-center pointer-events-none text-slate-400">
              ${icons.lock}
            </div>
            <input type="password" id="login-password" required placeholder="••••••••" class="w-full ${isAr ? "pr-10 pl-4" : "pl-10 pr-4"} py-3 bg-slate-50/70 border border-slate-200 rounded-2xl text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20 focus:bg-white transition">
          </div>
        </div>

        <button type="submit" id="login-btn" class="w-full py-3.5 bg-amber-400 hover:bg-amber-500 text-slate-950 rounded-2xl text-xs font-black transition shadow-md shadow-amber-400/20 flex items-center justify-center gap-2 hover:scale-[1.01] active:scale-[0.99] cursor-pointer mt-2">
          <span>${isAr ? "تسجيل الدخول للعيادة" : "Sign In to Clinic"}</span>
          ${isAr ? icons.arrowLeft : icons.arrowRight}
        </button>
      </form>

      <!-- 2. SIGNUP FORM -->
      <form id="signup-form" onsubmit="handleSignup(event)" class="space-y-3.5 hidden">
        <div class="space-y-1">
          <label class="block text-xs font-bold text-slate-700">${isAr ? "اسم العيادة أو المركز" : "Clinic or Center Name"}</label>
          <div class="relative">
            <div class="absolute inset-y-0 ${isAr ? "right-0 pr-3.5" : "left-0 pl-3.5"} flex items-center pointer-events-none text-slate-400">
              ${icons.building}
            </div>
            <input type="text" id="signup-clinic-name" required placeholder="${isAr ? "مثال: المركز الطبي التخصصي" : "e.g. Specialized Medical Center"}" class="w-full ${isAr ? "pr-10 pl-4" : "pl-10 pr-4"} py-2.5 bg-slate-50/70 border border-slate-200 rounded-2xl text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20 focus:bg-white">
          </div>
        </div>

        <div class="grid grid-cols-2 gap-2.5">
          <div class="space-y-1">
            <label class="block text-xs font-bold text-slate-700">${isAr ? "التخصص الرئيسي" : "Primary Specialty"}</label>
            <input type="text" id="signup-specialty" placeholder="${isAr ? "مثال: باطنة / أسنان" : "e.g. Dental / Internal"}" class="w-full px-3.5 py-2.5 bg-slate-50/70 border border-slate-200 rounded-2xl text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20 focus:bg-white">
          </div>
          <div class="space-y-1">
            <label class="block text-xs font-bold text-slate-700">${isAr ? "هاتف الواتساب" : "WhatsApp Phone"}</label>
            <input type="tel" id="signup-phone" required placeholder="+2010..." class="w-full px-3.5 py-2.5 bg-slate-50/70 border border-slate-200 rounded-2xl text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20 focus:bg-white font-mono" dir="ltr">
          </div>
        </div>

        <div class="space-y-1">
          <label class="block text-xs font-bold text-slate-700">${isAr ? "البريد الإلكتروني للمسؤول" : "Administrator Email"}</label>
          <div class="relative">
            <div class="absolute inset-y-0 ${isAr ? "right-0 pr-3.5" : "left-0 pl-3.5"} flex items-center pointer-events-none text-slate-400">
              ${icons.mail}
            </div>
            <input type="email" id="signup-email" required placeholder="dr@clinic.com" class="w-full ${isAr ? "pr-10 pl-4" : "pl-10 pr-4"} py-2.5 bg-slate-50/70 border border-slate-200 rounded-2xl text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20 focus:bg-white font-mono">
          </div>
        </div>

        <div class="space-y-1">
          <label class="block text-xs font-bold text-slate-700">${isAr ? "كلمة المرور" : "Password"}</label>
          <div class="relative">
            <div class="absolute inset-y-0 ${isAr ? "right-0 pr-3.5" : "left-0 pl-3.5"} flex items-center pointer-events-none text-slate-400">
              ${icons.lock}
            </div>
            <input type="password" id="signup-password" required minlength="6" placeholder="${isAr ? "اختر كلمة مرور قوية" : "Choose a strong password"}" class="w-full ${isAr ? "pr-10 pl-4" : "pl-10 pr-4"} py-2.5 bg-slate-50/70 border border-slate-200 rounded-2xl text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20 focus:bg-white">
          </div>
        </div>

        <button type="submit" id="signup-btn" class="w-full py-3.5 bg-amber-400 hover:bg-amber-500 text-slate-950 rounded-2xl text-xs font-black transition shadow-md shadow-amber-400/20 flex items-center justify-center gap-2 mt-2 hover:scale-[1.01] active:scale-[0.99] cursor-pointer">
          <span>${isAr ? "إنشاء حساب العيادة" : "Create Clinic Account"}</span>
          ${isAr ? icons.arrowLeft : icons.arrowRight}
        </button>
      </form>

      <!-- Card Footer -->
      <div class="pt-4 border-t border-slate-100 text-center text-xs text-slate-400 font-medium">
        ${brandCopyright}
      </div>

    </div>

    <!-- ============================================================== -->
    <!-- 2. LEFT SIDE: BRAND IDENTITY & INTERACTIVE SCATTERED DUST      -->
    <!-- ============================================================== -->
    <div id="brand-interactive-container" class="hidden lg:flex flex-1 flex-col justify-center items-center text-center p-8 relative min-h-[670px] select-none cursor-pointer">
      
      <!-- Interactive Constellation Canvas -->
      <canvas id="scatter-canvas" class="absolute inset-0 w-full h-full z-0 cursor-crosshair"></canvas>

      <!-- Brand Identity (No bounding box, clean and centered) -->
      <div id="brand-text-block" class="relative z-10 flex flex-col items-center space-y-4 max-w-sm pointer-events-none select-none">
        
        <!-- Brand Logo Icon -->
        <div class="w-[72px] h-[72px] bg-white border border-amber-200/90 rounded-3xl flex items-center justify-center text-amber-500 shadow-md shadow-amber-500/10 pointer-events-auto">
          <div class="w-10 h-10 flex items-center justify-center text-amber-500">
            ${icons.hagzLogo || icons.hospital}
          </div>
        </div>

        <!-- Project Name -->
        <div class="space-y-1.5">
          <div class="flex items-center justify-center gap-2.5">
            <h2 class="text-4xl font-black text-slate-900 tracking-tight">${brandName}</h2>
            <span class="text-xs px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-900 font-extrabold border border-amber-300 font-mono tracking-wider shadow-sm">${brandBadge}</span>
          </div>
          
          <!-- Slogan -->
          <p class="text-sm font-semibold text-slate-500 leading-relaxed max-w-xs mx-auto">
            ${brandSlogan}
          </p>
        </div>

      </div>

    </div>

  </div>

  <!-- Scripts -->
  <script>
    // Toggle language function
    function toggleAuthLanguage() {
      const current = '${lang}';
      const next = current === 'ar' ? 'en' : 'ar';
      localStorage.setItem('llm_portal_lang', next);
      document.cookie = 'portal_lang=' + next + '; path=/; max-age=31536000';
      const url = new URL(window.location.href);
      url.searchParams.set('lang', next);
      window.location.href = url.toString();
    }

    // Auto-sync preferred language if previously stored
    (function syncPreferredLang() {
      const stored = localStorage.getItem('llm_portal_lang');
      const url = new URL(window.location.href);
      if (stored && (stored === 'ar' || stored === 'en') && !url.searchParams.has('lang')) {
        if (stored !== '${lang}') {
          document.cookie = 'portal_lang=' + stored + '; path=/; max-age=31536000';
          url.searchParams.set('lang', stored);
          window.location.replace(url.toString());
        }
      }
    })();

    // Tab switching
    const SIGNUP_ALLOWED = ${signupAllowed};
    function switchAuthTab(tab) {
      if (tab !== 'login' && !SIGNUP_ALLOWED) return;
      const loginBtn = document.getElementById('tab-btn-login');
      const signupBtn = document.getElementById('tab-btn-signup');
      const loginForm = document.getElementById('login-form');
      const signupForm = document.getElementById('signup-form');
      const err = document.getElementById('auth-error-banner');
      err.classList.add('hidden');

      if (tab === 'login') {
        loginBtn.className = 'py-2.5 text-xs font-bold rounded-xl transition bg-amber-400 text-slate-950 shadow-sm flex items-center justify-center gap-1.5 cursor-pointer';
        signupBtn.className = 'py-2.5 text-xs font-bold rounded-xl transition text-slate-600 hover:text-slate-900 flex items-center justify-center gap-1.5 cursor-pointer';
        loginForm.classList.remove('hidden');
        signupForm.classList.add('hidden');
      } else {
        signupBtn.className = 'py-2.5 text-xs font-bold rounded-xl transition bg-amber-400 text-slate-950 shadow-sm flex items-center justify-center gap-1.5 cursor-pointer';
        loginBtn.className = 'py-2.5 text-xs font-bold rounded-xl transition text-slate-600 hover:text-slate-900 flex items-center justify-center gap-1.5 cursor-pointer';
        signupForm.classList.remove('hidden');
        loginForm.classList.add('hidden');
      }
    }

    // Login Submission
    async function handleLogin(e) {
      e.preventDefault();
      const email = document.getElementById('login-email').value.trim();
      const password = document.getElementById('login-password').value;
      const btn = document.getElementById('login-btn');
      const banner = document.getElementById('auth-error-banner');

      btn.disabled = true;
      btn.innerHTML = '<span>' + ('${lang}' === 'ar' ? 'جاري التحقق...' : 'Verifying...') + '</span>';
      banner.classList.add('hidden');

      try {
        const res = await fetch('/api/portal/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password })
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          throw new Error(data.error || ('${lang}' === 'ar' ? 'بيانات الدخول غير صحيحة' : 'Invalid email or password'));
        }

        // The session lives in an httpOnly cookie; nothing is stored where page scripts can read it.

        let target = '/portal';
        if (data.redirectTo) {
          target = data.redirectTo;
        } else if (data.clinics && data.clinics.length > 1) {
          target = '/select-clinic?email=' + encodeURIComponent(email);
        } else if (data.clinic && data.clinic.id) {
          target = '/portal?clinic_id=' + data.clinic.id;
        }

        const u = new URL(target, window.location.origin);
        u.searchParams.set('lang', '${lang}');
        window.location.href = u.toString();
      } catch (err) {
        banner.textContent = err.message;
        banner.classList.remove('hidden');
        btn.disabled = false;
        btn.innerHTML = '<span>' + ('${lang}' === 'ar' ? 'تسجيل الدخول للعيادة' : 'Sign In to Clinic') + '</span> ' + '${isAr ? icons.arrowLeft : icons.arrowRight}';
      }
    }

    // Signup Submission
    async function handleSignup(e) {
      e.preventDefault();
      const name = document.getElementById('signup-clinic-name').value.trim();
      const specialty = document.getElementById('signup-specialty').value.trim();
      const phone = document.getElementById('signup-phone').value.trim();
      const email = document.getElementById('signup-email').value.trim();
      const password = document.getElementById('signup-password').value;
      const btn = document.getElementById('signup-btn');
      const banner = document.getElementById('auth-error-banner');

      btn.disabled = true;
      btn.innerHTML = '<span>' + ('${lang}' === 'ar' ? 'جاري إنشاء العيادة...' : 'Creating clinic...') + '</span>';
      banner.classList.add('hidden');

      try {
        const res = await fetch('/api/portal/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, specialty, phone, email, password })
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          throw new Error(data.error || ('${lang}' === 'ar' ? 'فشل في إنشاء الحساب والعيادة' : 'Failed to create clinic account'));
        }

        // The session lives in an httpOnly cookie; nothing is stored where page scripts can read it.

        let target = '/portal';
        if (data.clinic && data.clinic.id) {
          target = '/portal?clinic_id=' + data.clinic.id;
        }

        const u = new URL(target, window.location.origin);
        u.searchParams.set('lang', '${lang}');
        window.location.href = u.toString();
      } catch (err) {
        banner.textContent = err.message;
        banner.classList.remove('hidden');
        btn.disabled = false;
        btn.innerHTML = '<span>' + ('${lang}' === 'ar' ? 'إنشاء حساب العيادة' : 'Create Clinic Account') + '</span> ' + '${isAr ? icons.arrowLeft : icons.arrowRight}';
      }
    }

    // Interactive on-click stardust burst animation
    (function initClickBurstAnimation() {
      const canvas = document.getElementById('scatter-canvas');
      const container = document.getElementById('brand-interactive-container');
      if (!canvas || !container) return;

      const ctx = canvas.getContext('2d');
      let width, height;

      function resize() {
        const dpr = window.devicePixelRatio || 1;
        width = container.offsetWidth;
        height = container.offsetHeight;
        canvas.width = width * dpr;
        canvas.height = height * dpr;
        ctx.scale(dpr, dpr);
      }
      window.addEventListener('resize', resize);
      resize();

      const particles = [];
      const ripples = [];
      let isPressed = false;

      class BurstParticle {
        constructor(x, y) {
          this.x = x;
          this.y = y;
          const angle = Math.random() * Math.PI * 2;
          const speed = Math.random() * 5.5 + 1.5;
          this.vx = Math.cos(angle) * speed;
          this.vy = Math.sin(angle) * speed;
          this.friction = 0.93;
          this.baseRadius = Math.random() * 2.2 + 2;
          this.radius = this.baseRadius;
          this.alpha = 1;
          this.decay = Math.random() * 0.016 + 0.012;
          this.color = Math.random() > 0.35 ? '#F59E0B' : '#FBBF24';
          this.isStar = Math.random() > 0.55;
          this.rotation = Math.random() * Math.PI;
          this.rotSpeed = (Math.random() - 0.5) * 0.09;
        }

        update() {
          this.vx *= this.friction;
          this.vy *= this.friction;
          this.x += this.vx;
          this.y += this.vy;
          this.rotation += this.rotSpeed;
          this.alpha -= this.decay;
        }

        draw() {
          if (this.alpha <= 0) return;
          ctx.save();
          ctx.globalAlpha = Math.max(0, this.alpha);
          ctx.fillStyle = this.color;

          if (this.isStar) {
            ctx.translate(this.x, this.y);
            ctx.rotate(this.rotation);
            const s = this.radius * 2.4;
            ctx.beginPath();
            ctx.moveTo(0, -s);
            ctx.quadraticCurveTo(0, 0, s * 0.45, 0);
            ctx.quadraticCurveTo(0, 0, 0, s);
            ctx.quadraticCurveTo(0, 0, -s * 0.45, 0);
            ctx.quadraticCurveTo(0, 0, 0, -s);
            ctx.closePath();
            if (this.alpha > 0.4) {
              ctx.shadowBlur = 8;
              ctx.shadowColor = this.color;
            }
            ctx.fill();
          } else {
            ctx.beginPath();
            ctx.arc(this.x, this.y, this.radius, 0, Math.PI * 2);
            if (this.alpha > 0.4) {
              ctx.shadowBlur = 6;
              ctx.shadowColor = this.color;
            }
            ctx.fill();
          }
          ctx.restore();
        }
      }

      function triggerBurst(clientX, clientY, count = 48) {
        const rect = canvas.getBoundingClientRect();
        const x = clientX - rect.left;
        const y = clientY - rect.top;

        for (let i = 0; i < count; i++) {
          particles.push(new BurstParticle(x, y));
        }

        ripples.push({
          x: x,
          y: y,
          radius: 8,
          maxRadius: 180,
          alpha: 0.85,
        });
      }

      container.addEventListener('pointerdown', (e) => {
        isPressed = true;
        triggerBurst(e.clientX, e.clientY, 48);
      });

      window.addEventListener('pointerup', () => {
        isPressed = false;
      });

      container.addEventListener('pointermove', (e) => {
        if (!isPressed) return;
        if (Math.random() > 0.25) {
          const rect = canvas.getBoundingClientRect();
          const x = e.clientX - rect.left;
          const y = e.clientY - rect.top;
          particles.push(new BurstParticle(x, y));
        }
      });

      function render() {
        ctx.clearRect(0, 0, width, height);

        for (let i = ripples.length - 1; i >= 0; i--) {
          const r = ripples[i];
          r.radius += 4.2;
          r.alpha -= 0.022;
          if (r.alpha <= 0 || r.radius >= r.maxRadius) {
            ripples.splice(i, 1);
          } else {
            ctx.save();
            ctx.beginPath();
            ctx.arc(r.x, r.y, r.radius, 0, Math.PI * 2);
            ctx.strokeStyle = '#F59E0B';
            ctx.globalAlpha = r.alpha * 0.55;
            ctx.lineWidth = 1.5;
            ctx.stroke();
            ctx.restore();
          }
        }

        for (let i = 0; i < particles.length; i++) {
          for (let j = i + 1; j < particles.length; j++) {
            const pi = particles[i];
            const pj = particles[j];
            const dx = pi.x - pj.x;
            const dy = pi.y - pj.y;
            const dist = Math.sqrt(dx * dx + dy * dy);
            if (dist < 80) {
              const lineAlpha = (1 - dist / 80) * Math.min(pi.alpha, pj.alpha) * 0.45;
              if (lineAlpha > 0.02) {
                ctx.save();
                ctx.beginPath();
                ctx.moveTo(pi.x, pi.y);
                ctx.lineTo(pj.x, pj.y);
                ctx.strokeStyle = '#F59E0B';
                ctx.globalAlpha = lineAlpha;
                ctx.lineWidth = 0.9;
                ctx.stroke();
                ctx.restore();
              }
            }
          }
        }

        for (let i = particles.length - 1; i >= 0; i--) {
          const p = particles[i];
          p.update();
          p.draw();
          if (p.alpha <= 0) {
            particles.splice(i, 1);
          }
        }

        requestAnimationFrame(render);
      }

      render();
    })();
  </script>
</body>
</html>`;
}

export function renderSelectClinicPageHtml(clinics: Array<{ id: number; name: string; address?: string; phone?: string; slug?: string }>, userEmail?: string): string {
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl" class="light">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>اختر العيادة | ${APP_NAME}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Cairo:wght@400;500;600;700;800;900&display=swap" rel="stylesheet">
  <script src="/tailwind.min.js"></script>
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
              400: '#FBBF24',
              500: '#F59E0B',
              600: '#D97706',
              700: '#B45309',
            },
            slate: {
              850: '#151F32',
              900: '#0F172A',
            }
          },
          fontFamily: {
            sans: ['Cairo', 'sans-serif'],
          }
        }
      }
    }
  </script>
  <style>
    * { font-family: 'Cairo', sans-serif; }
    body {
      background-color: #F8FAFC;
      background-image: radial-gradient(at 50% 0%, rgba(245, 158, 11, 0.08) 0px, transparent 60%);
    }
  </style>
</head>
<body class="text-slate-900 min-h-screen flex flex-col justify-between p-6 selection:bg-amber-400 selection:text-slate-950">

  <!-- Top Navbar -->
  <header class="max-w-4xl w-full mx-auto flex items-center justify-between py-3 border-b border-slate-200">
    <div class="flex items-center gap-2.5">
      <div class="w-10 h-10 bg-amber-50 border border-amber-200 rounded-xl flex items-center justify-center text-amber-500 shadow-sm">
        ${icons.hagzLogo || icons.hospital}
      </div>
      <div class="flex items-center gap-2">
        <span class="font-black text-base text-slate-900 tracking-tight">حجز</span>
        <span class="text-[11px] px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 font-bold border border-amber-300 font-mono">HAGZ</span>
      </div>
    </div>

    <div class="flex items-center gap-3">
      <div class="flex items-center gap-1.5 bg-white border border-slate-200 px-3 py-1.5 rounded-xl text-xs text-slate-700 shadow-sm">
        ${icons.user}
        <span class="font-mono">${userEmail || "admin@clinic.com"}</span>
      </div>
      <button onclick="logout()" class="p-2 rounded-xl bg-white border border-slate-200 hover:bg-rose-50 text-slate-500 hover:text-rose-600 transition shadow-sm" title="تسجيل الخروج">
        ${icons.logout}
      </button>
    </div>
  </header>

  <!-- Main Content Area -->
  <main class="max-w-4xl w-full mx-auto my-auto py-10 space-y-8">
    <div class="space-y-1.5 text-center sm:text-right">
      <h1 class="text-2xl sm:text-3xl font-black text-slate-900">اختر العيادة للمتابعة</h1>
      <p class="text-xs sm:text-sm text-slate-500">حدد العيادة التي ترغب في استعراض مواعيدها والتحكم بمساعدها الذكي اليوم:</p>
    </div>

    <!-- Clinic Cards Grid -->
    <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
      ${clinics.map(c => `
        <div class="p-6 rounded-3xl bg-white border border-slate-200 hover:border-amber-400 hover:shadow-xl hover:shadow-amber-500/5 transition flex flex-col justify-between space-y-5 shadow-sm group">
          <div class="space-y-3">
            <div class="flex items-start justify-between">
              <div class="w-12 h-12 rounded-2xl bg-amber-50 border border-amber-200/80 flex items-center justify-center text-amber-600 group-hover:scale-105 transition shadow-sm">
                ${icons.hospital}
              </div>
              <span class="px-2.5 py-1 rounded-full text-[11px] font-bold bg-amber-100 text-amber-900 border border-amber-200">
                فرع نشط
              </span>
            </div>
            <div>
              <h2 class="text-base font-bold text-slate-900 group-hover:text-amber-600 transition">${c.name}</h2>
              <p class="text-xs text-slate-500 mt-0.5">${c.address || "مدينة نصر، القاهرة"}</p>
            </div>
          </div>

          <div class="pt-3 border-t border-slate-100 flex items-center justify-between">
            <span class="text-xs text-slate-500 font-mono">${c.phone || "—"}</span>
            <a href="/portal?clinic_id=${c.id}" class="px-4 py-2.5 bg-amber-400 hover:bg-amber-500 text-slate-950 rounded-xl text-xs font-black transition flex items-center gap-1.5 shadow-sm shadow-amber-400/20">
              <span>الدخول للوحة التحكم</span>
              ${icons.arrowLeft}
            </a>
          </div>
        </div>
      `).join('')}

      <!-- Add New Clinic Action Card -->
      <div onclick="openAddClinicModal()" class="p-6 rounded-3xl bg-white/70 border-2 border-dashed border-slate-200 hover:border-amber-400 cursor-pointer transition flex flex-col items-center justify-center text-center space-y-3 min-h-[190px] group shadow-sm">
        <div class="w-12 h-12 rounded-2xl bg-amber-50 border border-amber-200 flex items-center justify-center text-amber-600 group-hover:scale-110 transition shadow-sm">
          ${icons.plus}
        </div>
        <div>
          <h3 class="text-sm font-bold text-slate-900 group-hover:text-amber-600 transition">إضافة فرع أو عيادة جديدة</h3>
          <p class="text-xs text-slate-500 mt-1">سجل عيادة جديدة واربطها بحسابك بسهولة</p>
        </div>
      </div>
    </div>
  </main>

  <!-- Add Clinic Modal -->
  <div id="add-clinic-modal" class="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-sm flex items-center justify-center p-4 hidden">
    <div class="bg-white border border-slate-200 rounded-3xl max-w-md w-full p-7 space-y-5 shadow-2xl">
      <div class="flex items-center justify-between border-b border-slate-100 pb-3">
        <h3 class="text-base font-bold text-slate-900">تسجيل عيادة جديدة</h3>
        <button onclick="closeAddClinicModal()" class="text-slate-400 hover:text-slate-600 text-xl font-bold">&times;</button>
      </div>
      <form onsubmit="submitNewClinic(event)" class="space-y-3.5">
        <div>
          <label class="block text-xs font-bold text-slate-700 mb-1">اسم العيادة</label>
          <input type="text" id="modal-clinic-name" required placeholder="مثال: عيادة الأمل" class="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 focus:outline-none focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20">
        </div>
        <div>
          <label class="block text-xs font-bold text-slate-700 mb-1">التخصص</label>
          <input type="text" id="modal-clinic-specialty" placeholder="مثال: جلدية وتجميل" class="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 focus:outline-none focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20">
        </div>
        <div>
          <label class="block text-xs font-bold text-slate-700 mb-1">رقم الهاتف / الواتساب</label>
          <input type="tel" id="modal-clinic-phone" required placeholder="+201..." class="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 focus:outline-none focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20 font-mono">
        </div>
        <div>
          <label class="block text-xs font-bold text-slate-700 mb-1">العنوان</label>
          <input type="text" id="modal-clinic-address" placeholder="مثال: الدقي، الجيزة" class="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 focus:outline-none focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20">
        </div>
        <div id="modal-error" class="hidden text-xs text-rose-600 bg-rose-50 p-2.5 rounded-xl border border-rose-200 text-center font-medium"></div>
        <button type="submit" id="modal-submit-btn" class="w-full py-3 bg-amber-400 hover:bg-amber-500 text-slate-950 rounded-xl text-xs font-black transition shadow-md shadow-amber-400/20 cursor-pointer">
          إنشاء العيادة والدخول
        </button>
      </form>
    </div>
  </div>

  <footer class="max-w-4xl w-full mx-auto text-center text-xs text-slate-400 font-medium pt-4">
    &copy; 2026 ${APP_NAME}
  </footer>

  <script>
    function logout() {
      localStorage.removeItem('portal_token');
      localStorage.removeItem('portal_user');
      localStorage.removeItem('portal_clinic');
      window.location.href = '/login';
    }

    function openAddClinicModal() {
      document.getElementById('add-clinic-modal').classList.remove('hidden');
    }

    function closeAddClinicModal() {
      document.getElementById('add-clinic-modal').classList.add('hidden');
    }

    async function submitNewClinic(e) {
      e.preventDefault();
      const name = document.getElementById('modal-clinic-name').value.trim();
      const specialty = document.getElementById('modal-clinic-specialty').value.trim();
      const phone = document.getElementById('modal-clinic-phone').value.trim();
      const address = document.getElementById('modal-clinic-address').value.trim();
      const errEl = document.getElementById('modal-error');
      const btn = document.getElementById('modal-submit-btn');

      btn.disabled = true;
      btn.textContent = 'جاري الإنشاء...';
      errEl.classList.add('hidden');

      try {
        const res = await fetch('/api/portal/clinic/onboard', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, specialty, phone, address, email: "${userEmail || ''}" })
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || 'فشل في إنشاء العيادة');
        window.location.href = '/portal?clinic_id=' + data.clinic.id;
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
        btn.disabled = false;
        btn.textContent = 'إنشاء العيادة والدخول';
      }
    }
  </script>
</body>
</html>`;
}
