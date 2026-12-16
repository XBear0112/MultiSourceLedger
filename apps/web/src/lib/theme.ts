export type ThemePreference = "system" | "light" | "dark";
export type EffectiveTheme = "light" | "dark";

const STORAGE_KEY = "msl_theme";
const DARK_THEME_COLOR = "#0f172a";
const LIGHT_THEME_COLOR = "#f8fafc";

/** 纯函数：偏好 + 系统是否深色 -> 实际主题 */
export function resolveEffectiveTheme(
  pref: ThemePreference,
  systemPrefersDark: boolean,
): EffectiveTheme {
  if (pref === "light") {
    return "light";
  }
  if (pref === "dark") {
    return "dark";
  }
  return systemPrefersDark ? "dark" : "light";
}

/** 纯函数：system -> light -> dark -> system */
export function nextThemePreference(pref: ThemePreference): ThemePreference {
  if (pref === "system") {
    return "light";
  }
  if (pref === "light") {
    return "dark";
  }
  return "system";
}

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "system" || value === "light" || value === "dark";
}

/** 安全读取系统偏好；Node / SSR 环境返回 false */
export function systemPrefersDark(): boolean {
  if (typeof globalThis.matchMedia !== "function") {
    return false;
  }
  try {
    return globalThis.matchMedia("(prefers-color-scheme: dark)").matches === true;
  } catch {
    return false;
  }
}

export function readStoredTheme(): ThemePreference {
  try {
    const storage = globalThis.localStorage;
    if (!storage) {
      return "system";
    }
    const raw = storage.getItem(STORAGE_KEY);
    return isThemePreference(raw) ? raw : "system";
  } catch {
    return "system";
  }
}

export function saveThemePreference(pref: ThemePreference): void {
  try {
    const storage = globalThis.localStorage;
    if (!storage) {
      return;
    }
    storage.setItem(STORAGE_KEY, pref);
  } catch {
    /* 隐私模式等场景下静默降级，不影响主流程 */
  }
}

/** 把主题同步到 DOM；无 DOM 时安全跳过 */
export function applyTheme(pref: ThemePreference): EffectiveTheme {
  const effective = resolveEffectiveTheme(pref, systemPrefersDark());
  if (typeof document === "undefined") {
    return effective;
  }
  const root = document.documentElement;
  root.classList.toggle("dark", effective === "dark");
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute("content", effective === "dark" ? DARK_THEME_COLOR : LIGHT_THEME_COLOR);
  }
  return effective;
}

export const THEME_STORAGE_KEY = STORAGE_KEY;
