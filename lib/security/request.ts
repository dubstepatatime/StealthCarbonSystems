import 'server-only'
import { keyedHash } from './crypto'

/**
 * True on Vercel. Its edge sets the client address headers itself (x-vercel-forwarded-for, x-real-ip) and
 * replaces whatever a client sent in them. Anywhere else no header is known to come from the edge: a client
 * can send any of them, and `next start` passes a client's X-Forwarded-For through untouched.
 */
export const onVercel = (): boolean => Boolean(process.env.VERCEL)

/** The headers Better Auth may read the client address from: only the one the Vercel edge sets, and none anywhere else. */
export const authIpHeaders = (): string[] => (onVercel() ? ['x-vercel-forwarded-for'] : [])

/**
 * The client address as the hosting edge reports it. Only a header the edge sets is trusted, so off Vercel
 * the address is unknown.
 */
export function clientIp(headers: Headers): string {
  if (!onVercel()) return 'unknown'
  const direct = headers.get('x-vercel-forwarded-for') ?? headers.get('x-real-ip')
  return direct ? direct.split(',')[0]!.trim() : 'unknown'
}

export const ipHash = (headers: Headers) => keyedHash(clientIp(headers))

/** True when a state-changing request comes from our own origin. */
export function sameOrigin(request: Request, appOrigin: string): boolean {
  const origin = request.headers.get('origin')
  if (origin) return origin === appOrigin
  const site = request.headers.get('sec-fetch-site')
  return site === 'same-origin'
}
