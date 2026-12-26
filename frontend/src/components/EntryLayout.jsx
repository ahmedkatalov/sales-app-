import BrandMark from './BrandMark';
import ThemeToggle from './ThemeToggle';
import './EntryLayout.css';

export default function EntryLayout({ children, workspace = false, themeControl }) {
  return <div className={`entry-page ${workspace ? 'entry-workspaces' : 'entry-signin'}`}>
    <header className="entry-header">
      <div className="entry-brand">
        <BrandMark size={40} />
        <div>Okvion <small>Sales</small></div>
      </div>
      {themeControl || <ThemeToggle />}
    </header>
    <main className="entry-main">
      <div className="entry-content">{children}</div>
    </main>
  </div>;
}
