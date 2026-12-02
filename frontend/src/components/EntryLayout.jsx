import ThemeToggle from './ThemeToggle';
import './EntryLayout.css';

export default function EntryLayout({ children, workspace = false, themeControl }) {
  return <div className={`entry-page ${workspace ? 'entry-workspaces' : 'entry-signin'}`}>
    <header className="entry-header">
      <div className="entry-brand">
        <img src="/favicon.svg?v=2" width="42" height="42" alt="" />
        <div>Okvion <small>Sales</small></div>
      </div>
      {themeControl || <ThemeToggle />}
    </header>

    {!workspace && <aside className="entry-intro" aria-labelledby="entry-intro-title">
      <div className="entry-intro-copy">
        <h2 id="entry-intro-title">Касса и склад<br /> в одной системе</h2>
        <p>Продажи, остатки и отчёты по всем точкам.</p>
      </div>
    </aside>}
    <main className="entry-main">
      <div className="entry-content">{children}</div>
    </main>
  </div>;
}
