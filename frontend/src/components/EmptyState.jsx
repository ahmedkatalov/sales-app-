import { Package } from "lucide-react";

export default function EmptyState({
  icon,
  title,
  text,
  actionLabel,
  onAction,
  secondaryLabel,
  onSecondary,
  className = "",
}) {
  return (
    <div
      className={`flex flex-col items-center justify-center ui-panel border-dashed px-6 py-12 text-center ${className}`}
    >
      <div className="mb-3 text-[var(--text-muted)]" aria-hidden="true">{icon || <Package size={26} />}</div>

      {title && <h3 className="text-lg font-semibold">{title}</h3>}
      {text && <p className="mt-1.5 max-w-sm text-sm leading-6 text-[var(--text-muted)]">{text}</p>}

      {(actionLabel || secondaryLabel) && (
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
          {actionLabel && onAction && (
            <button
              type="button"
              onClick={onAction}
              className="workspace-primary"
            >
              {actionLabel}
            </button>
          )}
          {secondaryLabel && onSecondary && (
            <button
              type="button"
              onClick={onSecondary}
              className="btn-white"
            >
              {secondaryLabel}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
