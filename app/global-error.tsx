'use client'

/**
 * Shown in place of the root layout when the layout itself fails, so it brings
 * its own html, body and stylesheet. Classes only: the production CSP refuses
 * inline styles, and Next's built-in error page uses them.
 */
import './globals.scss'

export default function GlobalError({ unstable_retry }: { error: Error & { digest?: string }; unstable_retry: () => void }) {
  return (
    <html lang="en">
      <head>
        <title>Something went wrong</title>
      </head>
      <body>
        <main className="sc-section">
          <div className="sc-wrap">
            <h1 className="sc-title">Something went wrong</h1>
            <p className="sc-lead">The page could not load. Please try again.</p>
            <div className="sc-actions">
              <button type="button" className="cds--btn cds--btn--primary" onClick={() => unstable_retry()}>Try again</button>
            </div>
          </div>
        </main>
      </body>
    </html>
  )
}
