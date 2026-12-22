export const metadata = { title: 'Page not found | SPUK' };

export default function NotFound() {
  return (
    <main className="nf">
      <img src="/logo.png" alt="SPUK" width="72" height="72" />
      <h1>This page does not exist.</h1>
      <p>The address may be wrong, or the page has moved.</p>
      <a className="btn ring" href="/">Back to SPUK</a>
    </main>
  );
}
