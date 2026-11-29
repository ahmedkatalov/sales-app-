export default function ReportShareBar({ rows, label }) {
  const positiveRows = rows.filter((row) => row.value > 0);
  const total = positiveRows.reduce((sum, row) => sum + row.value, 0);

  return (
    <div className="report-share-bar" role="img" aria-label={label}>
      {positiveRows.map((row) => (
        <span key={row.key} style={{ flexBasis: `${row.value / total * 100}%`, backgroundColor: row.color }} />
      ))}
    </div>
  );
}
