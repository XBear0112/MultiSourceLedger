import { useState, type FormEvent } from "react";
import { ApiError, type ApiClient } from "../lib/api";

export interface AuthGateProps {
  api: ApiClient;
  onAuthenticated: () => void;
  onToggleTheme: () => void;
  themeLabel: string;
}

export function AuthGate({ api, onAuthenticated, onToggleTheme, themeLabel }: AuthGateProps) {
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting) {
      return;
    }
    if (password === "") {
      setErrorMessage("请输入访问口令");
      return;
    }
    setSubmitting(true);
    setErrorMessage(null);
    try {
      await api.login(password);
      setPassword("");
      onAuthenticated();
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 401) {
          setErrorMessage("口令不正确，请重试");
        } else if (error.status === 503) {
          setErrorMessage("服务尚未配置（缺少 WEB_ADMIN_PASSWORD 或数据库绑定）");
        } else if (error.status === 0) {
          setErrorMessage(`网络异常：${error.message}`);
        } else {
          setErrorMessage(`登录失败（HTTP ${error.status}）：${error.message}`);
        }
      } else {
        setErrorMessage("登录失败：未知错误");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-dvh flex items-center justify-center bg-slate-50 dark:bg-slate-950 px-4">
      <div className="w-full max-w-sm rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-sm">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold tracking-tight">MultiSourceLedger</h1>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              单用户账本 · 请输入访问口令
            </p>
          </div>
          <button
            type="button"
            onClick={onToggleTheme}
            className="rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            {themeLabel}
          </button>
        </div>

        <form className="mt-5 space-y-3" onSubmit={handleSubmit}>
          <label className="block text-xs font-medium text-slate-600 dark:text-slate-300" htmlFor="password">
            访问口令
          </label>
          <div className="relative">
            <input
              id="password"
              name="password"
              type={showPassword ? "text" : "password"}
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 pr-16 text-sm outline-none focus:border-emerald-500"
              placeholder="请输入口令"
            />
            <button
              type="button"
              onClick={() => setShowPassword((prev) => !prev)}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded px-2 py-1 text-xs text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
            >
              {showPassword ? "隐藏" : "显示"}
            </button>
          </div>

          {errorMessage && (
            <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">
              {errorMessage}
            </p>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-lg bg-emerald-600 px-3 py-2.5 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-60"
          >
            {submitting ? "登录中…" : "登录"}
          </button>
        </form>
      </div>
    </div>
  );
}
