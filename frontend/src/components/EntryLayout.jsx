import { Check, Layers3, Mail, Store, UserRound } from 'lucide-react';
import ThemeToggle from './ThemeToggle';
import './EntryLayout.css';

const STEPS = [{ label: 'Вход в аккаунт', Icon: UserRound }, { label: 'Код из почты', Icon: Mail }, { label: 'Выбор точки', Icon: Store }];

export default function EntryLayout({ children, stage = 1, workspace = false, themeControl }) {
  return <div className={`entry-page${workspace ? ' entry-workspaces' : ''}`}>
    <header className="entry-header">
      <div className="entry-brand"><span><Layers3 size={24} strokeWidth={1.7} /></span><div>okvion <small>sales</small></div></div>
      {themeControl || <ThemeToggle />}
    </header>
    <main className="entry-main">
      {!workspace && <section className="entry-intro" aria-label="Вход в Okvion Sales">
        <h2>Рабочее пространство</h2>
        <ol className="entry-journey" aria-label="Этапы входа">
          {STEPS.map(({ label, Icon }, index) => <li key={label} aria-current={stage === index + 1 ? 'step' : undefined}>
            {stage > index + 1 ? <Check size={19} aria-hidden="true" /> : <Icon size={19} aria-hidden="true" />}
            <span>{label}</span>
          </li>)}
        </ol>
      </section>}
      <div className="entry-content">{children}</div>
    </main>
  </div>;
}
