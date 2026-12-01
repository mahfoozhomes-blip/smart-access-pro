import {
  createContext,
  forwardRef,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import { createPortal } from 'react-dom';
import { cx } from '../lib/cx';
import { initials } from '../lib/format';
import { Icon, type IconName } from './Icon';

/* ------------------------------------------------------------------ button */

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'success';
type ButtonSize = 'sm' | 'md' | 'lg';

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  /* Jewel-tone gold: bright metal needs deep ink, never white. */
  primary:
    'sheen bg-[linear-gradient(135deg,#fbbf24_0%,#f59e0b_55%,#d97706_100%)] text-[#241703] shadow-[inset_0_1px_0_rgba(255,255,255,0.45),0_12px_26px_-14px_rgba(245,158,11,0.7)] hover:brightness-[1.05] disabled:opacity-50',
  secondary:
    'bg-[#192234] text-navy-800 border border-white/10 shadow-[inset_0_1px_0_rgba(255,255,255,0.05)] hover:bg-[#1f2937] hover:border-white/20 disabled:opacity-45',
  ghost:
    'bg-transparent text-navy-400 hover:bg-white/[0.07] hover:text-navy-900 disabled:opacity-45',
  danger:
    'bg-[linear-gradient(135deg,#e11d48_0%,#be123c_100%)] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.22),0_10px_22px_-14px_rgba(225,29,72,0.8)] hover:brightness-110 disabled:opacity-50',
  success:
    'bg-[linear-gradient(135deg,#047857_0%,#065f46_100%)] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.22),0_10px_22px_-14px_rgba(4,120,87,0.8)] hover:brightness-110 disabled:opacity-50',
};

const BUTTON_SIZES: Record<ButtonSize, string> = {
  sm: 'h-9 px-3 text-[13px] gap-1.5 rounded-lg',
  md: 'h-10 px-4 text-sm gap-2 rounded-lg',
  lg: 'h-12 px-5 text-[15px] gap-2 rounded-xl',
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: IconName;
  iconRight?: IconName;
  fullWidth?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = 'primary',
    size = 'md',
    loading = false,
    icon,
    iconRight,
    fullWidth,
    className,
    children,
    disabled,
    type = 'button',
    ...rest
  },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cx(
        'inline-flex items-center justify-center font-medium transition-[color,background-color,border-color,box-shadow,transform,filter] duration-150 active:scale-[0.97] disabled:cursor-not-allowed',
        BUTTON_VARIANTS[variant],
        BUTTON_SIZES[size],
        fullWidth && 'w-full',
        className,
      )}
      {...rest}
    >
      {loading ? <Spinner className="h-4 w-4" /> : icon ? <Icon name={icon} className="h-4 w-4" /> : null}
      {children}
      {iconRight && !loading ? <Icon name={iconRight} className="h-4 w-4" /> : null}
    </button>
  );
});

export function IconButton({
  icon,
  label,
  variant = 'ghost',
  size = 'md',
  className,
  ...rest
}: {
  icon: IconName;
  label: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cx(
        'inline-flex items-center justify-center rounded-lg transition-[color,background-color,border-color,transform] duration-150 active:scale-95 disabled:cursor-not-allowed',
        BUTTON_VARIANTS[variant],
        size === 'sm' ? 'h-8 w-8' : size === 'lg' ? 'h-11 w-11' : 'h-9 w-9',
        className,
      )}
      {...rest}
    >
      <Icon name={icon} className={size === 'sm' ? 'h-4 w-4' : 'h-[18px] w-[18px]'} />
    </button>
  );
}

/* -------------------------------------------------------------------- misc */

export function Spinner({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <svg className={cx('animate-spin', className)} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="3" opacity="0.25" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

export function Badge({
  children,
  tone = 'neutral',
  dot,
  className,
}: {
  children: ReactNode;
  tone?: 'neutral' | 'success' | 'danger' | 'warning' | 'info' | 'demo' | 'brand';
  dot?: boolean;
  className?: string;
}) {
  const tones: Record<string, string> = {
    neutral: 'border-white/10 bg-[#1b2536] text-navy-500',
    success: 'border-emerald-400/30 bg-emerald-500/15 text-emerald-200',
    danger: 'border-coral-400/30 bg-coral-500/15 text-coral-300',
    warning: 'border-amber-400/30 bg-amber-500/15 text-amber-200',
    info: 'border-indigo-400/30 bg-indigo-500/15 text-indigo-200',
    brand: 'border-amber-400/30 bg-amber-500/15 text-amber-200',
    demo: 'border-amber-400/30 bg-amber-500/15 text-amber-200',
  };
  return (
    <span
      className={cx(
        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide',
        'shadow-[inset_0_1px_0_rgba(255,255,255,0.14)]',
        tones[tone],
        className,
      )}
    >
      {dot && <span className={cx('h-1.5 w-1.5 rounded-full', DOT_TONES[tone])} />}
      {children}
    </span>
  );
}

const DOT_TONES: Record<string, string> = {
  neutral: 'bg-navy-400',
  success: 'bg-emerald-400',
  danger: 'bg-coral-400',
  warning: 'bg-amber-400',
  info: 'bg-indigo-400',
  brand: 'bg-amber-400',
  demo: 'bg-amber-400',
};

/** States that represent a live, reachable controller or credential. */
const LIVE_STATES = new Set(['online', 'active', 'locked', 'granted']);

const STATUS_MAP: Record<string, { label: string; tone: 'success' | 'danger' | 'neutral' | 'warning' }> = {
  online: { label: 'Online', tone: 'success' },
  offline: { label: 'Offline', tone: 'danger' },
  unknown: { label: 'Unknown', tone: 'neutral' },
  active: { label: 'Active', tone: 'success' },
  pending: { label: 'Pending', tone: 'warning' },
  expired: { label: 'Expired', tone: 'neutral' },
  disabled: { label: 'Disabled', tone: 'neutral' },
  unconfigured: { label: 'Not configured', tone: 'warning' },
  granted: { label: 'Granted', tone: 'success' },
  denied: { label: 'Denied', tone: 'danger' },
  info: { label: 'Info', tone: 'neutral' },
  revoked: { label: 'Revoked', tone: 'danger' },
  used: { label: 'Used', tone: 'neutral' },
  locked: { label: 'Locked', tone: 'success' },
  unlocked: { label: 'Unlocked', tone: 'warning' },
};

export function StatusPill({
  status,
  label,
  className,
}: {
  status: string;
  label?: string;
  className?: string;
}) {
  const entry = STATUS_MAP[status] ?? { label: status, tone: 'neutral' as const };
  const live = LIVE_STATES.has(status);
  return (
    <Badge
      tone={entry.tone}
      className={cx(
        'gap-1.5',
        live && 'shadow-[0_0_20px_-10px_rgba(52,211,153,0.95)]',
        className,
      )}
    >
      <span className="relative inline-flex h-1.5 w-1.5 shrink-0 items-center justify-center">
        {live && (
          <span
            aria-hidden="true"
            className="absolute inline-flex h-1.5 w-1.5 animate-dot-ping rounded-full bg-emerald-400"
          />
        )}
        <span
          aria-hidden="true"
          className={cx(
            'relative inline-flex h-1.5 w-1.5 rounded-full',
            live
              ? 'bg-emerald-300 shadow-[0_0_8px_rgba(110,231,183,0.9)]'
              : DOT_TONES[entry.tone],
          )}
        />
      </span>
      <span className="mono text-[10px] tracking-[0.08em]">{label ?? entry.label}</span>
    </Badge>
  );
}

/* -------------------------------------------------------------- telemetry */

type TelemetryTone = 'default' | 'success' | 'warning' | 'danger';

/**
 * Instrument-style key/value strip: monospace values, hairline type labels.
 * Used for node, link, firmware, heartbeat and stream readouts.
 */
export function Telemetry({
  items,
  className,
}: {
  items: { label: string; value: ReactNode; tone?: TelemetryTone }[];
  className?: string;
}) {
  const tones: Record<TelemetryTone, string> = {
    default: 'text-navy-600',
    success: 'text-emerald-300',
    warning: 'text-amber-300',
    danger: 'text-coral-300',
  };
  return (
    <dl className={cx('flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-1.5', className)}>
      {items.map((item) => (
        <div key={item.label} className="flex min-w-0 items-baseline gap-1.5">
          <dt className="telemetry shrink-0">{item.label}</dt>
          <dd className={cx('mono min-w-0 truncate text-[11px] font-medium', tones[item.tone ?? 'default'])}>
            {item.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/* ------------------------------------------------------------- copy action */

/** Copies a value and confirms in place, with a screen-reader announcement. */
export function CopyButton({
  value,
  label = 'Copy',
  compact = false,
  className,
}: {
  value: string;
  label?: string;
  compact?: boolean;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const copy = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
      } else {
        const area = document.createElement('textarea');
        area.value = value;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
      }
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard denial leaves the value visible in place; nothing to undo.
    }
  };

  return (
    <button
      type="button"
      onClick={() => void copy()}
      aria-label={copied ? 'Copied to clipboard' : `${label}: ${value}`}
      title={copied ? 'Copied' : `${label} — ${value}`}
      className={cx(
        'copy-chip mono shrink-0',
        copied && 'border-emerald-400/40 bg-emerald-400/10 text-emerald-300',
        className,
      )}
    >
      <Icon name={copied ? 'check' : 'copy'} className="h-3 w-3" />
      {!compact && <span>{copied ? 'Copied' : label}</span>}
      <span className="sr-only" aria-live="polite">
        {copied ? 'Copied to clipboard' : ''}
      </span>
    </button>
  );
}

export function Avatar({
  name,
  size = 'md',
  className,
}: {
  name: string;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}) {
  const sizes = { sm: 'h-8 w-8 text-[11px]', md: 'h-10 w-10 text-xs', lg: 'h-12 w-12 text-sm' };
  return (
    <span
      className={cx(
        'inline-flex shrink-0 items-center justify-center rounded-full border border-white/10 bg-[#192234] font-semibold text-navy-800',
        sizes[size],
        className,
      )}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  );
}

/* -------------------------------------------------------------------- card */

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <section className={cx('card', className)}>{children}</section>;
}

export function CardHeader({
  title,
  description,
  action,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cx('flex flex-wrap items-start justify-between gap-3 border-b border-white/10 px-5 py-4 sm:px-6', className)}>
      <div className="min-w-0">
        <h2 className="text-[15px] font-semibold text-navy-900">{title}</h2>
        {description && <p className="mt-0.5 text-[13px] text-navy-500">{description}</p>}
      </div>
      {action}
    </div>
  );
}

export function StatCard({
  label,
  value,
  hint,
  icon,
  tone = 'default',
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  icon?: IconName;
  tone?: 'default' | 'success' | 'danger' | 'warning';
}) {
  const tones = {
    default: 'bg-amber-500/[0.12] text-amber-300 ring-1 ring-amber-400/25',
    success: 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/25',
    danger: 'bg-coral-500/15 text-coral-300 ring-1 ring-coral-400/25',
    warning: 'bg-amber-500/15 text-amber-300 ring-1 ring-amber-400/25',
  };
  return (
    <div className="card card-pad">
      <div className="flex items-start justify-between gap-2">
        <p className="text-[13px] font-medium text-navy-500">{label}</p>
        {icon && (
          <span className={cx('inline-flex h-8 w-8 items-center justify-center rounded-lg', tones[tone])}>
            <Icon name={icon} className="h-4 w-4" />
          </span>
        )}
      </div>
      <p className="mt-2 text-2xl font-semibold tracking-tight text-navy-900">{value}</p>
      {hint && <p className="mt-1 text-xs text-navy-400">{hint}</p>}
    </div>
  );
}

/* ------------------------------------------------------------------- forms */

export function Field({
  label,
  htmlFor,
  hint,
  error,
  children,
  className,
  optional,
}: {
  label: string;
  htmlFor?: string;
  hint?: ReactNode;
  error?: string | null;
  children: ReactNode;
  className?: string;
  optional?: boolean;
}) {
  return (
    <div className={className}>
      <label htmlFor={htmlFor} className="label">
        {label}
        {optional && <span className="ml-1 font-normal text-navy-400">(optional)</span>}
      </label>
      {children}
              {error ? (
        <p className="mt-1.5 text-xs font-medium text-coral-300">{error}</p>
      ) : hint ? (
        <p className="mt-1.5 text-xs text-navy-400">{hint}</p>
      ) : null}
    </div>
  );
}

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & { invalid?: boolean }>(
  function Input({ className, invalid, ...rest }, ref) {
    return <input ref={ref} className={cx('input', invalid && 'border-coral-400', className)} {...rest} />;
  },
);

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(
  function Select({ className, children, ...rest }, ref) {
    return (
      <select ref={ref} className={cx('input appearance-none pr-9', className)} {...rest}>
        {children}
      </select>
    );
  },
);

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(
  function Textarea({ className, ...rest }, ref) {
    return <textarea ref={ref} className={cx('input min-h-[88px] resize-y', className)} {...rest} />;
  },
);

export function Toggle({
  checked,
  onChange,
  label,
  description,
  disabled,
  id,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  description?: string;
  disabled?: boolean;
  id?: string;
}) {
  const generated = useId();
  const fieldId = id ?? generated;
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <label htmlFor={fieldId} className="text-sm font-medium text-navy-700">
          {label}
        </label>
        {description && <p className="mt-0.5 text-xs leading-relaxed text-navy-500">{description}</p>}
      </div>
      <button
        id={fieldId}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cx(
          'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-all duration-200 disabled:opacity-50',
          checked
            ? 'border-emerald-400/40 bg-emerald-500 shadow-[inset_0_1px_0_rgba(255,255,255,0.2),0_0_16px_-6px_rgba(16,185,129,0.8)]'
            : 'border-white/10 bg-white/10 shadow-[inset_0_1px_2px_rgba(0,0,0,0.35)]',
        )}
      >
        <span
          className={cx(
            'inline-block h-[18px] w-[18px] transform rounded-full bg-white shadow-[0_2px_6px_rgba(0,0,0,0.45)] transition-transform duration-200 ease-spring',
            checked ? 'translate-x-[23px]' : 'translate-x-[3px]',
          )}
        />
      </button>
    </div>
  );
}

export function Alert({
  tone = 'info',
  title,
  children,
  action,
  className,
}: {
  tone?: 'info' | 'success' | 'warning' | 'danger';
  title?: string;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  const styles = {
    info: 'border-indigo-400/30 bg-indigo-500/10 text-indigo-100',
    success: 'border-emerald-400/30 bg-emerald-500/10 text-emerald-100',
    warning: 'border-amber-400/30 bg-amber-500/10 text-amber-100',
    danger: 'border-coral-400/30 bg-coral-500/10 text-coral-300',
  };
  const icons: Record<string, IconName> = { info: 'info', success: 'check', warning: 'alert', danger: 'alert' };
  return (
    <div className={cx('flex items-start gap-3 rounded-xl border px-4 py-3 text-[13px] shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]', styles[tone], className)}>
      <Icon name={icons[tone]} className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="min-w-0 flex-1">
        {title && <p className="font-semibold">{title}</p>}
        {children && <div className={cx('leading-relaxed', title && 'mt-0.5')}>{children}</div>}
      </div>
      {action}
    </div>
  );
}

export function EmptyState({
  icon = 'info',
  title,
  description,
  action,
}: {
  icon?: IconName;
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-14 text-center">
      <span className="mb-3 inline-flex h-11 w-11 items-center justify-center rounded-full border border-white/10 bg-[#192234] text-navy-400">
        <Icon name={icon} className="h-5 w-5" />
      </span>
      <p className="text-sm font-semibold text-navy-800">{title}</p>
      {description && <p className="mt-1 max-w-sm text-[13px] leading-relaxed text-navy-500">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/* ---------------------------------------------------------- scroll lock */

/**
 * Reference-counted body scroll lock. Nested dialogs (a modal that opens a
 * confirm) must not unlock the page when only the inner one closes, and the
 * scrollbar gutter is compensated so the bento layout does not jump sideways.
 */
const scrollLock: { depth: number; overflow: string; paddingRight: string } = {
  depth: 0,
  overflow: '',
  paddingRight: '',
};

function lockBodyScroll(): () => void {
  if (typeof document === 'undefined') return () => undefined;
  if (scrollLock.depth === 0) {
    scrollLock.overflow = document.body.style.overflow;
    scrollLock.paddingRight = document.body.style.paddingRight;
    const gutter = window.innerWidth - document.documentElement.clientWidth;
    document.body.style.overflow = 'hidden';
    if (gutter > 0) document.body.style.paddingRight = `${gutter}px`;
    document.body.dataset.scrollLocked = 'true';
  }
  scrollLock.depth += 1;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    scrollLock.depth = Math.max(0, scrollLock.depth - 1);
    if (scrollLock.depth > 0) return;
    document.body.style.overflow = scrollLock.overflow;
    document.body.style.paddingRight = scrollLock.paddingRight;
    delete document.body.dataset.scrollLocked;
  };
}

/* ------------------------------------------------------------------- modal */

export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  size = 'md',
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  size?: 'sm' | 'md' | 'lg';
}) {
  const titleId = useId();
  const descriptionId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  // Callers pass inline handlers, so keep the latest one without re-running the
  // effect (which would steal focus and re-lock the page on every render).
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const unlock = lockBodyScroll();
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCloseRef.current();
    };
    document.addEventListener('keydown', handler);
    restoreFocusRef.current = document.activeElement as HTMLElement | null;
    const frame = window.requestAnimationFrame(() => {
      panelRef.current?.focus({ preventScroll: true });
    });
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener('keydown', handler);
      unlock();
      restoreFocusRef.current?.focus?.({ preventScroll: true });
    };
  }, [open]);

  if (!open) return null;
  const widths = { sm: 'max-w-md', md: 'max-w-xl', lg: 'max-w-3xl' };

  // Portalled to <body>: the page wrapper animates its opacity, which keeps a
  // stacking context alive and would otherwise trap the dialog underneath the
  // fixed mobile taskbar.
  return createPortal(
    <div className="fixed inset-0 z-[90] flex items-end justify-center sm:items-center sm:p-6">
      <div
        className="absolute inset-0 animate-backdrop-in bg-[#05070b]/80"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
        className={cx(
          'modal-panel glass-modal relative z-10 flex w-full flex-col overflow-hidden rounded-t-3xl outline-none animate-sheet-in sm:animate-modal-in sm:rounded-3xl',
          widths[size],
        )}
      >
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-white/10 px-5 py-4 sm:px-6">
          <div className="min-w-0">
            <h2 id={titleId} className="text-base font-semibold text-navy-900">
              {title}
            </h2>
            {description && (
              <p id={descriptionId} className="mt-1 text-[13px] leading-relaxed text-navy-500">
                {description}
              </p>
            )}
          </div>
          <IconButton icon="close" label="Close dialog" onClick={onClose} />
        </div>
        <div className="modal-body min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-6">{children}</div>
        {footer && (
          <div className="modal-footer shrink-0 border-t border-white/10 bg-[#0f1622]/95 px-5 pt-3.5 sm:px-6">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  tone = 'danger',
  busy,
  onConfirm,
  onCancel,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'primary' | 'danger' | 'success';
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  onClose?: () => void;
  children?: ReactNode;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose ?? onCancel}
      title={title}
      description={description}
      size="sm"
      footer={
        <>
          <Button variant="secondary" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button variant={tone} onClick={onConfirm} loading={busy}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {children ?? (
        <p className="text-[13px] leading-relaxed text-navy-600">
          This action is recorded in the audit log. Make sure you intend to continue.
        </p>
      )}
    </Modal>
  );
}

/* --------------------------------------------------------------- segmented */

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className,
}: {
  options: { value: T; label: string; count?: number }[];
  value: T;
  onChange: (next: T) => void;
  ariaLabel: string;
  className?: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={cx(
        'inline-flex flex-wrap gap-1 rounded-xl border border-white/10 bg-[#0f1622] p-1',
        className,
      )}
    >
      {options.map((option) => (
        <button
          key={option.value}
          role="tab"
          type="button"
          aria-selected={value === option.value}
          onClick={() => onChange(option.value)}
          className={cx(
            'rounded-lg px-3 py-1.5 text-[13px] font-medium transition-all duration-200 ease-smooth',
            value === option.value
              ? 'bg-[#27344a] text-navy-900 shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]'
              : 'text-navy-400 hover:bg-white/[0.05] hover:text-navy-900',
          )}
        >
          {option.label}
          {typeof option.count === 'number' && (
            <span className="ml-1.5 text-navy-400">{option.count}</span>
          )}
        </button>
      ))}
    </div>
  );
}

/* ----------------------------------------------------------- icon tile */

export function IconTile({
  icon,
  tone = 'brand',
  className,
  size = 'md',
}: {
  icon: IconName;
  tone?: 'brand' | 'green' | 'violet' | 'amber' | 'red' | 'slate';
  className?: string;
  size?: 'sm' | 'md' | 'lg';
}) {
  const tones: Record<string, string> = {
    brand: 'bg-amber-500/[0.12] text-amber-300 ring-1 ring-amber-400/25',
    green: 'bg-emerald-500/[0.14] text-emerald-300 ring-1 ring-emerald-400/25',
    violet: 'bg-indigo-500/[0.14] text-indigo-300 ring-1 ring-indigo-400/25',
    amber: 'bg-amber-500/[0.14] text-amber-300 ring-1 ring-amber-400/25',
    red: 'bg-coral-500/[0.14] text-coral-300 ring-1 ring-coral-400/25',
    slate: 'bg-[#1b2536] text-navy-400 ring-1 ring-white/10',
  };
  const sizes = { sm: 'h-9 w-9', md: 'h-11 w-11', lg: 'h-14 w-14' };
  const iconSizes = { sm: 'h-4 w-4', md: 'h-5 w-5', lg: 'h-7 w-7' };
  return (
    <span
      className={cx(
        'inline-flex shrink-0 items-center justify-center rounded-xl shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]',
        tones[tone],
        sizes[size],
        className,
      )}
    >
      <Icon name={icon} className={iconSizes[size]} strokeWidth={1.8} />
    </span>
  );
}

/* --------------------------------------------------------- action menu */

export interface ActionMenuItem {
  label: string;
  icon?: IconName;
  onSelect: () => void;
  tone?: 'default' | 'danger' | 'success';
  disabled?: boolean;
}

/**
 * Three-dot menu used by the credential and user lists. It is portalled and
 * positioned against the trigger so a row at the bottom of the viewport (or
 * inside a horizontally scrolling table) cannot clip the menu or let the fixed
 * mobile taskbar cover its last option.
 */
export function ActionMenu({ items, label = 'More actions' }: { items: ActionMenuItem[]; label?: string }) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ top: number; left: number; width: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    const handler = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    const dismiss = () => setOpen(false);
    document.addEventListener('pointerdown', handler);
    document.addEventListener('keydown', escape);
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', dismiss, true);
    return () => {
      document.removeEventListener('pointerdown', handler);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', dismiss, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const place = () => {
      const trigger = triggerRef.current?.getBoundingClientRect();
      if (!trigger) return;
      const width = Math.min(176, window.innerWidth - 16);
      const height = menuRef.current?.offsetHeight ?? items.length * 34 + 8;
      const gap = 6;
      const spaceBelow = window.innerHeight - trigger.bottom - gap;
      const spaceAbove = trigger.top - gap;
      const openUp = spaceBelow < height && spaceAbove > spaceBelow;
      const top = openUp
        ? Math.max(8, trigger.top - Math.min(height, spaceAbove) - gap)
        : Math.min(trigger.bottom + gap, window.innerHeight - height - 8);
      const left = Math.min(Math.max(8, trigger.right - width), window.innerWidth - width - 8);
      setPosition({ top: Math.max(8, top), left, width });
    };
    place();
    const frame = window.requestAnimationFrame(place);
    return () => window.cancelAnimationFrame(frame);
  }, [open, items.length]);

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-navy-400 transition hover:bg-white/[0.08] hover:text-navy-900"
      >
        <Icon name="more" className="h-[18px] w-[18px]" />
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={label}
            style={position ? { top: position.top, left: position.left, width: position.width } : { opacity: 0 }}
            className="glass-panel fixed z-[95] max-h-[60vh] origin-top-right animate-pop-in overflow-y-auto overscroll-contain py-1"
          >
            {items.map((item) => (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                onClick={() => {
                  setOpen(false);
                  item.onSelect();
                }}
                className={cx(
                  'flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40',
                  item.tone === 'danger'
                    ? 'text-coral-300 hover:bg-coral-500/10'
                    : item.tone === 'success'
                      ? 'text-emerald-300 hover:bg-emerald-400/10'
                      : 'text-navy-700 hover:bg-white/[0.07]',
                )}
              >
                {item.icon && <Icon name={item.icon} className="h-4 w-4" />}
                {item.label}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}

/* -------------------------------------------------------------- page head */

export function ScreenHeader({
  title,
  subtitle,
  back,
  actions,
  badge,
}: {
  title: string;
  subtitle?: string;
  back?: () => void;
  actions?: ReactNode;
  badge?: ReactNode;
}) {
  return (
    <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
        {back && (
          <button
            type="button"
            onClick={back}
            aria-label="Go back"
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-navy-700 transition hover:bg-white/[0.1] hover:text-brand-300"
          >
            <Icon name="arrowLeft" className="h-[18px] w-[18px]" />
          </button>
        )}
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-[20px] font-semibold tracking-tight text-navy-900 sm:text-[22px]">{title}</h1>
            {badge}
          </div>
          {subtitle && (
            <p className="mt-0.5 max-w-2xl text-[12.5px] leading-relaxed text-navy-500">{subtitle}</p>
          )}
        </div>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function PageHeader({
  title,
  description,
  actions,
  badge,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
  badge?: ReactNode;
}) {
  return (
    <div className="mb-5 flex flex-wrap items-start justify-between gap-3 sm:mb-6">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-semibold tracking-tight text-navy-900 sm:text-[22px]">{title}</h1>
          {badge}
        </div>
        {description && (
          <p className="mt-1 max-w-2xl text-[13px] leading-relaxed text-navy-500">{description}</p>
        )}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/* ------------------------------------------------------------------ toast */

interface ToastItem {
  id: number;
  title: string;
  description?: string;
  tone: 'success' | 'error' | 'info';
}

interface ToastApi {
  push: (toast: Omit<ToastItem, 'id'>) => void;
  success: (title: string, description?: string) => void;
  error: (title: string, description?: string) => void;
  info: (title: string, description?: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const remove = (id: number) => setToasts((list) => list.filter((t) => t.id !== id));
  const push = (toast: Omit<ToastItem, 'id'>) => {
    const id = Date.now() + Math.random();
    setToasts((list) => [...list.slice(-2), { ...toast, id }]);
    window.setTimeout(() => remove(id), 5200);
  };

  const api: ToastApi = {
    push,
    success: (title, description) => push({ title, description, tone: 'success' }),
    error: (title, description) => push({ title, description, tone: 'error' }),
    info: (title, description) => push({ title, description, tone: 'info' }),
  };

  return (
    <ToastContext.Provider value={api}>
      {children}
      {createPortal(
        <div
          className="pointer-events-none fixed inset-x-0 bottom-[calc(env(safe-area-inset-bottom,0px)+5.5rem)] z-[100] flex flex-col items-center gap-2 px-4 sm:bottom-6 sm:left-auto sm:right-6 sm:items-end sm:px-0"
          aria-live="polite"
          aria-atomic="false"
        >
          {toasts.map((toast) => (
          <div
            key={toast.id}
            role="status"
            className={cx(
              'glass-panel pointer-events-auto w-full max-w-sm animate-pop-in px-4 py-3',
              toast.tone === 'success' && 'border-emerald-400/40',
              toast.tone === 'error' && 'border-coral-400/40',
              toast.tone === 'info' && 'border-white/10',
            )}
          >
            <div className="flex items-start gap-2.5">
              <span
                className={cx(
                  'mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full',
                  toast.tone === 'success' && 'bg-emerald-500/20 text-emerald-300',
                  toast.tone === 'error' && 'bg-coral-500/20 text-coral-300',
                  toast.tone === 'info' && 'bg-white/10 text-navy-500',
                )}
              >
                <Icon
                  name={toast.tone === 'success' ? 'check' : toast.tone === 'error' ? 'alert' : 'info'}
                  className="h-3.5 w-3.5"
                />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-semibold text-navy-900">{toast.title}</p>
                {toast.description && (
                  <p className="mt-0.5 text-xs leading-relaxed text-navy-500">{toast.description}</p>
                )}
              </div>
              <button
                type="button"
                onClick={() => remove(toast.id)}
                className="text-navy-400 transition hover:text-navy-900"
                aria-label="Dismiss notification"
              >
                <Icon name="close" className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
          ))}
        </div>,
        document.body,
      )}
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used inside ToastProvider');
  return ctx;
}
