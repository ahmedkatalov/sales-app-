import BrandMark from './BrandMark';
import ThemeToggle from './ThemeToggle';
import street from '../assets/entry-street.webp';
import './EntryLayout.css';

export default function EntryLayout({ children, workspace = false, themeControl }) {
  const brand = <div className="entry-brand">
    <BrandMark size={40} />
    <div>Okvion <small>Sales</small></div>
  </div>;
  const theme = themeControl || <ThemeToggle />;

  return <div className={`entry-page ${workspace ? 'entry-workspaces' : 'entry-signin'}`}>
    {workspace ? <header className="entry-header">{brand}{theme}</header> : <>
      <header className="entry-cover">
        <img src={street} alt="" width="1122" height="1402" fetchPriority="high" />
        <div className="entry-wordmark">
          {brand}
          <p>Касса <span>·</span> Склад <span>·</span> Аналитика</p>
        </div>
      </header>
      <div className="entry-theme">{theme}</div>
    </>}
    <main className="entry-main">
      <div className="entry-content">{children}</div>
    </main>
  </div>;
}
