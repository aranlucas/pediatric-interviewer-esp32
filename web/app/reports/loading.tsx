export default function ReportsLoading() {
  return (
    <main className="report-library-gate">
      <output className="loading-status">
        <span className="loading-cat" aria-hidden="true">
          AC
        </span>
        <span>Loading completed reports…</span>
      </output>
    </main>
  );
}
