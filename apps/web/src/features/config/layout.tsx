import type { ReactNode } from 'react';
import { AlertCircle, Inbox, RefreshCw } from 'lucide-react';

export function PageHeader({
  title,
  count,
  description,
  actions
}: {
  readonly title: string;
  readonly count?: number;
  readonly description?: string;
  readonly actions?: ReactNode;
}) {
  return (
    <header className="config-page__header">
      <div className="config-page__title">
        <h1 tabIndex={-1}>{title}</h1>
        {count !== undefined ? <span aria-label={`共 ${count} 项`}>{count}</span> : null}
        {description ? <p>{description}</p> : null}
      </div>
      {actions ? <div className="config-page__actions">{actions}</div> : null}
    </header>
  );
}

export function SettingsCard({
  title,
  description,
  actions,
  children
}: {
  readonly title: string;
  readonly description?: string;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="settings-card">
      <header className="settings-card__header">
        <div>
          <h2>{title}</h2>
          {description ? <p>{description}</p> : null}
        </div>
        {actions ? <div className="settings-card__actions">{actions}</div> : null}
      </header>
      <div className="settings-card__body">{children}</div>
    </section>
  );
}

export function SettingsRow({
  label,
  hint,
  children
}: {
  readonly label: string;
  readonly hint?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="settings-row">
      <div className="settings-row__label">
        <span>{label}</span>
        {hint ? <small>{hint}</small> : null}
      </div>
      <div className="settings-row__value">{children}</div>
    </div>
  );
}

export type StatusTone = 'neutral' | 'complete' | 'attention' | 'blocked';

export function StatusBadge({
  tone = 'neutral',
  children
}: {
  readonly tone?: StatusTone;
  readonly children: ReactNode;
}) {
  return <span className={`config-badge config-badge--${tone}`}>{children}</span>;
}

export function ErrorNotice({
  message,
  onRetry,
  retryLabel = '重试读取'
}: {
  readonly message: string;
  readonly onRetry?: () => void;
  readonly retryLabel?: string;
}) {
  return (
    <div className="config-notice config-notice--error" role="alert">
      <AlertCircle size={15} aria-hidden="true" />
      <span>{message}</span>
      {onRetry ? (
        <button type="button" className="quiet-button" onClick={onRetry}>
          <RefreshCw size={13} aria-hidden="true" />
          {retryLabel}
        </button>
      ) : null}
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action
}: {
  readonly title: string;
  readonly description?: string;
  readonly action?: ReactNode;
}) {
  return (
    <div className="config-empty" role="status">
      <Inbox size={22} strokeWidth={1.4} aria-hidden="true" />
      <strong>{title}</strong>
      {description ? <p>{description}</p> : null}
      {action}
    </div>
  );
}

export function LoadingState({ label }: { readonly label: string }) {
  return (
    <p className="config-loading" role="status">
      {label}
    </p>
  );
}
