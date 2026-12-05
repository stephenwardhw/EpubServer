import { ShieldCheck, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { loginAccount, registerReader, setupInitialAdmin } from '../api';
import type { User } from '../types';

interface AuthModalProps {
  hasAdmin: boolean;
  initialMode?: 'login' | 'register' | 'setup-admin';
  reason?: string;
  onSuccess: (user: User) => void;
  onClose: () => void;
}

export function AuthModal({ hasAdmin, initialMode, reason, onSuccess, onClose }: AuthModalProps) {
  const defaultMode = !hasAdmin ? 'setup-admin' : initialMode || 'login';
  const [mode, setMode] = useState<'login' | 'register' | 'setup-admin'>(defaultMode);
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      if (mode === 'setup-admin') {
        const res = await setupInitialAdmin({ username, email, password });
        onSuccess(res.user);
      } else if (mode === 'register') {
        const res = await registerReader({ username, email, password });
        onSuccess(res.user);
      } else {
        const res = await loginAccount({ identifier, password });
        onSuccess(res.user);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-[#FBF9F5] dark:bg-[#1A1816] text-[#1C1917] dark:text-[#F5F2EB] border border-stone-200 dark:border-stone-800 rounded-xl shadow-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-stone-200 dark:border-stone-800 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-[#9A3412]" />
            <h2 className="font-serif text-lg font-medium">
              {mode === 'setup-admin'
                ? 'Initial Administrator Setup'
                : mode === 'register'
                  ? 'Create Reader Account'
                  : 'Sign In to Folio'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-stone-200/60 dark:hover:bg-stone-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          {mode === 'setup-admin' ? (
            <p className="text-xs leading-relaxed text-stone-600 dark:text-stone-300 bg-stone-100 dark:bg-stone-900 border border-stone-200 dark:border-stone-800 rounded-lg p-3">
              No administrator account has been claimed yet. Create the primary Administrator credentials to secure
              the Admin Console and manage Reader accounts.
            </p>
          ) : reason ? (
            <p className="text-xs leading-relaxed text-stone-600 dark:text-stone-300 bg-stone-100 dark:bg-stone-900 border border-stone-200 dark:border-stone-800 rounded-lg p-3">
              {reason}
            </p>
          ) : null}

          {hasAdmin && (
            <div className="flex items-center gap-1 p-1 bg-stone-100 dark:bg-stone-900 rounded-lg text-xs">
              <button
                type="button"
                onClick={() => {
                  setMode('login');
                  setError('');
                }}
                className={`flex-1 py-1.5 rounded-md font-medium transition-colors cursor-pointer ${
                  mode === 'login'
                    ? 'bg-white dark:bg-stone-800 text-[#1C1917] dark:text-white shadow-xs'
                    : 'text-stone-600 dark:text-stone-400'
                }`}
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode('register');
                  setError('');
                }}
                className={`flex-1 py-1.5 rounded-md font-medium transition-colors cursor-pointer ${
                  mode === 'register'
                    ? 'bg-white dark:bg-stone-800 text-[#1C1917] dark:text-white shadow-xs'
                    : 'text-stone-600 dark:text-stone-400'
                }`}
              >
                New Reader
              </button>
            </div>
          )}

          {mode === 'login' ? (
            <div>
              <label className="block text-xs font-medium text-stone-600 dark:text-stone-300 mb-1">
                Username or Email
              </label>
              <input
                type="text"
                required
                value={identifier}
                onChange={(e) => setIdentifier(e.target.value)}
                placeholder="reader@example.com"
                className="w-full px-3 py-2 text-sm rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
              />
            </div>
          ) : (
            <>
              <div>
                <label className="block text-xs font-medium text-stone-600 dark:text-stone-300 mb-1">
                  Username
                </label>
                <input
                  type="text"
                  required
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="stephen"
                  className="w-full px-3 py-2 text-sm rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-stone-600 dark:text-stone-300 mb-1">
                  Email Address
                </label>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="stephen@example.com"
                  className="w-full px-3 py-2 text-sm rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                />
              </div>
            </>
          )}

          <div>
            <label className="block text-xs font-medium text-stone-600 dark:text-stone-300 mb-1">
              Password
            </label>
            <input
              type="password"
              required
              minLength={mode === 'login' ? 1 : 8}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={mode === 'login' ? 'Enter password' : 'Minimum 8 characters'}
              className="w-full px-3 py-2 text-sm rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-900 focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
            />
          </div>

          {error && (
            <p className="text-xs text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-lg px-3 py-2">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full py-2.5 px-4 text-sm font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] disabled:opacity-50 transition-colors cursor-pointer"
          >
            {submitting
              ? 'Processing...'
              : mode === 'setup-admin'
                ? 'Create Administrator Account'
                : mode === 'register'
                  ? 'Register Reader Account'
                  : 'Sign In'}
          </button>
        </form>
      </div>
    </div>
  );
}
