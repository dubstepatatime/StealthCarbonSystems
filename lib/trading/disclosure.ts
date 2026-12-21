/**
 * The risk disclosure an owner accepts before the agent may trade live.
 *
 * Raise the version whenever the wording changes. An acknowledgement keeps the version it was given for, and
 * one of an older version no longer counts: the desk asks again, and the agent does not buy on the live book
 * until the owner accepts the wording as it reads now. It may still sell, so it never strands a position.
 */
export const RISK_DISCLOSURE_VERSION = '2026-11'

/** True when the owner accepted the current version of the disclosure. */
export function isRiskAcknowledged(agent: { riskAcknowledgedAt: Date | null; riskDisclosureVersion: string | null }): boolean {
  return agent.riskAcknowledgedAt !== null && agent.riskDisclosureVersion === RISK_DISCLOSURE_VERSION
}
