export default function WorkspaceHeading({ icon: Icon, title, description, context, actions, embedded = false }) {
  const Heading = embedded ? 'h2' : 'h1';

  return (
    <header className={`workspace-heading${embedded ? ' is-embedded' : ''}`}>
      <div className="workspace-heading-info">
        <span className="workspace-heading-icon" aria-hidden="true"><Icon size={23} strokeWidth={1.8} /></span>
        <div className="workspace-heading-copy">
          {context && <div className="workspace-heading-context">{context}</div>}
          <Heading>{title}</Heading>
          {description && <p>{description}</p>}
        </div>
      </div>
      {actions && <div className="workspace-heading-actions">{actions}</div>}
    </header>
  );
}
