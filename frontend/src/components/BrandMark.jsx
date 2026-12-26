// Тот же контур, что на иконке приложения, с акцентом выбранной темы.
export default function BrandMark({ size = 32 }) {
  return <svg className="brand-mark" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
    <rect width="64" height="64" rx="16" fill="var(--ui-primary-bg)" />
    <path d="M34 16H24l-8 8v17l7 7h18l7-7v-8M25 36h14M43 16h5v9"
      fill="none" stroke="var(--ui-primary-ink)" strokeWidth="5.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}
