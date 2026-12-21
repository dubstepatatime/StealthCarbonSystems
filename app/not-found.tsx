import Link from 'next/link'

/**
 * Unknown URLs and notFound() render here, inside the root layout. Classes
 * only: the production CSP refuses inline styles, and Next's built-in 404 uses them.
 */
export default function NotFound() {
  return (
    <section className="sc-section">
      <div className="sc-wrap">
        <h1 className="sc-title">Page not found</h1>
        <p className="sc-lead">This page does not exist.</p>
        <div className="sc-actions">
          <Link className="cds--btn cds--btn--primary" href="/">Go to the home page</Link>
        </div>
      </div>
    </section>
  )
}
