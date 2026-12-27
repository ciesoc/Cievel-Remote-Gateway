// Authentic Material You dynamic tonal palette generator using OKLCH perceptual color math.
// Zero external dependencies — generates full Material Design 3 light & dark schemes from any seed hex.

export const SEED_PRESETS = [
  { name: '海洋蓝', hex: '#0061A4' },
  { name: '极光靛', hex: '#4355B9' },
  { name: '青瓷青', hex: '#006A6A' },
  { name: '鸢尾紫', hex: '#6750A4' },
  { name: '森林翠', hex: '#1B6D38' },
  { name: '琥珀金', hex: '#8F4E00' },
  { name: '珊瑚红', hex: '#B3261E' },
  { name: '暮光粉', hex: '#984061' },
];

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgb(c) {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(Math.max(c, 0), 1 / 2.4) - 0.055;
}

function hexToRgb(hex) {
  const clean = String(hex || '#0061A4').replace('#', '').trim();
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  const n = Number.parseInt(full, 16);
  if (!Number.isFinite(n)) return [0, 97, 164];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(r, g, b) {
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
  return (
    '#' +
    [clamp(r), clamp(g), clamp(b)]
      .map((v) => v.toString(16).padStart(2, '0'))
      .join('')
  );
}

function rgbToOklch(r255, g255, b255) {
  const r = srgbToLinear(r255 / 255);
  const g = srgbToLinear(g255 / 255);
  const b = srgbToLinear(b255 / 255);

  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);

  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;

  const C = Math.hypot(a, bb);
  let H = (Math.atan2(bb, a) * 180) / Math.PI;
  if (H < 0) H += 360;
  return { L, C, H };
}

function oklchToLinearRgb(L, C, Hdeg) {
  const h = (Hdeg * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);

  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  return [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

function inGamut(rgb) {
  return rgb.every((v) => v >= -0.0005 && v <= 1.0005);
}

// Convert M3 tone (0..100) into perceptual OKLCH lightness roughly aligned with HCT tone curves
function toneToOklchL(tone) {
  const t = Math.max(0, Math.min(100, tone)) / 100;
  // Slightly lifted mid-high mapping closely matching Material HCT luminance feel
  return Math.pow(t, 0.92);
}

function toneHex(hue, chroma, tone) {
  if (tone <= 0) return '#000000';
  if (tone >= 100) return '#ffffff';
  const L = toneToOklchL(tone);
  // Natural chroma taper at extreme light/dark tones
  let targetC = chroma * Math.sin(Math.PI * (tone / 100) * 0.95 + 0.05);
  let rgb = oklchToLinearRgb(L, targetC, hue);

  if (!inGamut(rgb)) {
    let low = 0;
    let high = targetC;
    for (let i = 0; i < 14; i++) {
      const mid = (low + high) / 2;
      const test = oklchToLinearRgb(L, mid, hue);
      if (inGamut(test)) {
        low = mid;
        rgb = test;
      } else {
        high = mid;
      }
    }
  }
  return rgbToHex(
    linearToSrgb(rgb[0]) * 255,
    linearToSrgb(rgb[1]) * 255,
    linearToSrgb(rgb[2]) * 255
  );
}

export function generateM3Scheme(seedHex, isDark = false) {
  const [r, g, b] = hexToRgb(seedHex);
  const seed = rgbToOklch(r, g, b);
  const h = Number.isFinite(seed.H) ? seed.H : 245;

  // Tonal palette chromas aligned with Material Design 3 Tonal Spot recipe
  const pC = Math.max(0.11, Math.min(0.19, seed.C * 1.15));
  const sC = Math.max(0.032, Math.min(0.055, pC * 0.34));
  const tC = Math.max(0.075, Math.min(0.13, pC * 0.72));
  const nC = Math.min(0.014, pC * 0.08);
  const nvC = Math.min(0.028, pC * 0.16);
  const tH = (h + 62) % 360;

  // Error, Success, Warning palettes harmonized slightly in chroma
  const errH = 26;
  const errC = 0.18;
  const okH = 148;
  const okC = 0.13;
  const warnH = 62;
  const warnC = 0.14;

  const P = (t) => toneHex(h, pC, t);
  const S = (t) => toneHex(h, sC, t);
  const T = (t) => toneHex(tH, tC, t);
  const N = (t) => toneHex(h, nC, t);
  const NV = (t) => toneHex(h, nvC, t);
  const E = (t) => toneHex(errH, errC, t);
  const OK = (t) => toneHex(okH, okC, t);
  const W = (t) => toneHex(warnH, warnC, t);

  if (!isDark) {
    return {
      '--md-sys-color-primary': P(43),
      '--md-sys-color-on-primary': '#ffffff',
      '--md-sys-color-primary-container': P(91),
      '--md-sys-color-on-primary-container': P(14),

      '--md-sys-color-secondary': S(44),
      '--md-sys-color-on-secondary': '#ffffff',
      '--md-sys-color-secondary-container': S(91),
      '--md-sys-color-on-secondary-container': S(15),

      '--md-sys-color-tertiary': T(44),
      '--md-sys-color-on-tertiary': '#ffffff',
      '--md-sys-color-tertiary-container': T(91),
      '--md-sys-color-on-tertiary-container': T(15),

      '--md-sys-color-error': E(44),
      '--md-sys-color-on-error': '#ffffff',
      '--md-sys-color-error-container': E(92),
      '--md-sys-color-on-error-container': E(16),

      '--md-sys-color-success': OK(40),
      '--md-sys-color-on-success': '#ffffff',
      '--md-sys-color-success-container': OK(91),
      '--md-sys-color-on-success-container': OK(15),

      '--md-sys-color-warning': W(48),
      '--md-sys-color-on-warning': '#ffffff',
      '--md-sys-color-warning-container': W(91),
      '--md-sys-color-on-warning-container': W(16),

      '--md-sys-color-surface': N(98),
      '--md-sys-color-surface-dim': N(88),
      '--md-sys-color-surface-bright': N(99),
      '--md-sys-color-surface-container-lowest': '#ffffff',
      '--md-sys-color-surface-container-low': N(96),
      '--md-sys-color-surface-container': N(93.5),
      '--md-sys-color-surface-container-high': N(91),
      '--md-sys-color-surface-container-highest': N(88.5),

      '--md-sys-color-on-surface': N(13),
      '--md-sys-color-on-surface-variant': NV(35),
      '--md-sys-color-outline': NV(54),
      '--md-sys-color-outline-variant': NV(82),

      '--md-sys-color-inverse-surface': N(22),
      '--md-sys-color-inverse-on-surface': N(95),
      '--md-sys-color-inverse-primary': P(80),
      '--md-sys-color-scrim': '#000000',
      '--md-sys-color-shadow': '#000000',
    };
  }

  return {
    '--md-sys-color-primary': P(80),
    '--md-sys-color-on-primary': P(18),
    '--md-sys-color-primary-container': P(31),
    '--md-sys-color-on-primary-container': P(91),

    '--md-sys-color-secondary': S(80),
    '--md-sys-color-on-secondary': S(20),
    '--md-sys-color-secondary-container': S(31),
    '--md-sys-color-on-secondary-container': S(91),

    '--md-sys-color-tertiary': T(80),
    '--md-sys-color-on-tertiary': T(20),
    '--md-sys-color-tertiary-container': T(31),
    '--md-sys-color-on-tertiary-container': T(91),

    '--md-sys-color-error': E(80),
    '--md-sys-color-on-error': E(20),
    '--md-sys-color-error-container': E(30),
    '--md-sys-color-on-error-container': E(92),

    '--md-sys-color-success': OK(78),
    '--md-sys-color-on-success': OK(16),
    '--md-sys-color-success-container': OK(28),
    '--md-sys-color-on-success-container': OK(91),

    '--md-sys-color-warning': W(82),
    '--md-sys-color-on-warning': W(19),
    '--md-sys-color-warning-container': W(30),
    '--md-sys-color-on-warning-container': W(91),

    '--md-sys-color-surface': N(10),
    '--md-sys-color-surface-dim': N(9),
    '--md-sys-color-surface-bright': N(26),
    '--md-sys-color-surface-container-lowest': N(6.5),
    '--md-sys-color-surface-container-low': N(13),
    '--md-sys-color-surface-container': N(15.5),
    '--md-sys-color-surface-container-high': N(19.5),
    '--md-sys-color-surface-container-highest': N(24),

    '--md-sys-color-on-surface': N(91),
    '--md-sys-color-on-surface-variant': NV(80),
    '--md-sys-color-outline': NV(61),
    '--md-sys-color-outline-variant': NV(33),

    '--md-sys-color-inverse-surface': N(91),
    '--md-sys-color-inverse-on-surface': N(22),
    '--md-sys-color-inverse-primary': P(43),
    '--md-sys-color-scrim': '#000000',
    '--md-sys-color-shadow': '#000000',
  };
}

export function resolveIsDark(mode) {
  if (mode === 'dark') return true;
  if (mode === 'light') return false;
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function applyM3Theme({ seedColor = '#0061A4', themeMode = 'system' } = {}) {
  const isDark = resolveIsDark(themeMode);
  const tokens = generateM3Scheme(seedColor, isDark);
  const root = document.documentElement;
  root.dataset.theme = isDark ? 'dark' : 'light';
  root.dataset.themeMode = themeMode;
  for (const [key, value] of Object.entries(tokens)) {
    root.style.setProperty(key, value);
  }
  try {
    localStorage.setItem('cievel-gateway-theme', JSON.stringify({ seedColor, themeMode }));
  } catch {
    // ignore storage errors
  }
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', tokens['--md-sys-color-surface']);
  return { isDark, tokens };
}
