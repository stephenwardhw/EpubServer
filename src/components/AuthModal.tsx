import { CheckCircle2, Mail, ShieldCheck, X } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { loginAccount, registerReader, resendVerificationEmail, setupInitialAdmin } from '../api';
import type { User } from '../types';

interface AuthModalProps {
  hasAdmin: boolean;
  privateServer?: boolean;
  smtpConfigured?: boolean;
  initialMode?: 'login' | 'register' | 'setup-admin';
  reason?: string;
  initialError?: string;
  onSuccess: (user: User) => void;
  onClose: () => void;
}

export function AuthModal({
  hasAdmin,
  privateServer = false,
  smtpConfigured = true,
  initialMode,
  reason,
  initialError = '',
  onSuccess,
  onClose,
}: AuthModalProps) {
  const computedDefault = !hasAdmin
    ? 'setup-admin'
    : privateServer && initialMode === 'register'
      ? 'login'
      : initialMode || 'login';

  const [mode, setMode] = useState<'login' | 'register' | 'setup-admin'>(computedDefault);
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(initialError);

  const [pendingVerificationEmail, setPendingVerificationEmail] = useState<string | null>(null);
  const [verificationMessage, setVerificationMessage] = useState('');
  const [unverifiedLoginEmail, setUnverifiedLoginEmail] = useState<string | null>(null);
  const [resending, setResending] = useState(false);
  const [resendNotice, setResendNotice] = useState('');

  useEffect(() => {
    if (hasAdmin && privateServer && mode === 'register') {
      setMode('login');
    }
  }, [hasAdmin, privateServer, mode]);

  useEffect(() => {
    if (initialError) {
      setError(initialError);
    }
  }, [initialError]);

  const handleResend = async (targetEmail: string) => {
    setResending(true);
    setResendNotice('');
    setError('');
    try {
      const res = await resendVerificationEmail(targetEmail);
      setResendNotice(res.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to resend verification email');
    } finally {
      setResending(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    setResendNotice('');
    setUnverifiedLoginEmail(null);
    setSubmitting(true);
    try {
      if (mode === 'setup-admin') {
        const res = await setupInitialAdmin({ username, email, password });
        onSuccess(res.user);
      } else if (mode === 'register') {
        const res = await registerReader({ username, email, password });
        if (res.requiresVerification) {
          setPendingVerificationEmail(res.email || email.trim());
          setVerificationMessage(
            res.message || `Verification link sent to ${res.email || email.trim()}. Check your inbox to activate your account.`
          );
          setPassword('');
          return;
        }
        if (res.user) {
          onSuccess(res.user);
        }
      } else {
        const res = await loginAccount({ identifier, password });
        onSuccess(res.user);
      }
    } catch (err) {
      const typed = err as Error & { requiresEmailVerification?: boolean; email?: string };
      setError(typed instanceof Error ? typed.message : 'Authentication failed');
      if (typed.requiresEmailVerification && typed.email) {
        setUnverifiedLoginEmail(typed.email);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 h-[100dvh] z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] overflow-y-auto">
      <div className="my-auto w-full max-w-md max-h-full bg-[#FBF9F5] dark:bg-[#1A1816] text-[#1C1917] dark:text-[#F5F2EB] border border-stone-200 dark:border-stone-800 rounded-xl shadow-2xl overflow-hidden flex flex-col">
        <div className="px-5 sm:px-6 py-4 border-b border-stone-200 dark:border-stone-800 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            {pendingVerificationEmail ? (
              <Mail className="w-4 h-4 text-[#9A3412] shrink-0" />
            ) : (
              <ShieldCheck className="w-4 h-4 text-[#9A3412] shrink-0" />
            )}
            <h2 className="font-serif text-lg font-medium truncate">
              {pendingVerificationEmail
                ? 'Verify Your Email'
                : mode === 'setup-admin'
                  ? 'Initial Administrator Setup'
                  : mode === 'register'
                    ? 'Create Reader Account'
                    : 'Sign In to Bookshelf'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close authentication modal"
            className="p-1.5 rounded-lg hover:bg-stone-200/60 dark:hover:bg-stone-800 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {pendingVerificationEmail ? (
          <div className="p-5 sm:p-6 space-y-4 flex-1 min-h-0 overflow-y-auto overscroll-contain">
            <div className="flex items-start gap-3 p-3.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-900 dark:text-emerald-200">
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-700 dark:text-emerald-400" />
              <div className="space-y-1">
                <p className="font-medium">Confirmation email dispatched</p>
                <p className="leading-relaxed">{verificationMessage}</p>
              </div>
            </div>

            <p className="text-xs text-stone-600 dark:text-stone-300 leading-relaxed">
              Open the verification link sent to{' '}
              <span className="font-mono font-medium text-[#1C1917] dark:text-white">{pendingVerificationEmail}</span>{' '}
              to activate your Reader account. Once verified, you can sign in immediately.
            </p>

            {resendNotice && (
              <p className="text-xs text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 rounded-lg px-3 py-2">
                {resendNotice}
              </p>
            )}

            {error && (
              <p className="text-xs text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-lg px-3 py-2">
                {error}
              </p>
            )}

            <div className="flex flex-col sm:flex-row gap-2 pt-1">
              <button
                type="button"
                disabled={resending}
                onClick={() => handleResend(pendingVerificationEmail)}
                className="flex-1 py-2 px-3 text-xs font-medium rounded-lg border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 disabled:opacity-50 cursor-pointer"
              >
                {resending ? 'Sending...' : 'Resend Verification Email'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setPendingVerificationEmail(null);
                  setMode('login');
                  setIdentifier(pendingVerificationEmail);
                  setError('');
                  setResendNotice('');
                }}
                className="flex-1 py-2 px-3 text-xs font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] cursor-pointer"
              >
                Return to Sign In
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="p-5 sm:p-6 space-y-4 flex-1 min-h-0 overflow-y-auto overscroll-contain">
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

            {hasAdmin && !privateServer ? (
              <div className="flex items-center gap-1 p-1 bg-stone-100 dark:bg-stone-900 rounded-lg text-xs">
                <button
                  type="button"
                  onClick={() => {
                    setMode('login');
                    setError('');
                    setUnverifiedLoginEmail(null);
                    setResendNotice('');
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
                    setUnverifiedLoginEmail(null);
                    setResendNotice('');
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
            ) : hasAdmin && privateServer ? (
              <p className="text-xs leading-relaxed text-stone-600 dark:text-stone-300 bg-stone-100 dark:bg-stone-900 border border-stone-200 dark:border-stone-800 rounded-lg p-3">
                This is a private server. Public registration is disabled; new Reader accounts are created by an
                administrator.
              </p>
            ) : null}

            {!privateServer && mode === 'register' && !smtpConfigured && (
              <p className="text-xs leading-relaxed text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 rounded-lg p-3">
                Email verification is required for self-registration, but SMTP is not configured in{' '}
                <code className="font-mono">.env</code> yet. Configure <code className="font-mono">SMTP_HOST</code> or
                ask an administrator to create your account.
              </p>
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

            {resendNotice && (
              <p className="text-xs text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 rounded-lg px-3 py-2">
                {resendNotice}
              </p>
            )}

            {error && (
              <div className="text-xs text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-lg px-3 py-2 space-y-2">
                <p>{error}</p>
                {unverifiedLoginEmail && (
                  <button
                    type="button"
                    disabled={resending}
                    onClick={() => handleResend(unverifiedLoginEmail)}
                    className="text-xs font-medium underline hover:no-underline cursor-pointer disabled:opacity-50"
                  >
                    {resending ? 'Sending verification email...' : `Resend verification email to ${unverifiedLoginEmail}`}
                  </button>
                )}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting || (!privateServer && mode === 'register' && !smtpConfigured)}
              className="w-full py-2.5 px-4 text-sm font-medium rounded-lg bg-[#9A3412] text-white hover:bg-[#7C2D12] disabled:opacity-50 transition-colors cursor-pointer"
            >
              {submitting
                ? 'Processing...'
                : mode === 'setup-admin'
                  ? 'Create Administrator Account'
                  : mode === 'register'
                    ? 'Register & Send Verification Email'
                    : 'Sign In'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
