/**
 * What a book owes when it is funded with more than the agent's capital setting, and what it pays.
 *
 * Shared by the engine's mark and by a settings save, so both settle a book the same way.
 */
import { maxBig, minBig, ZERO, type Big } from './money'

export interface CapitalSettlement {
  /** Taken out of the cash and off the funding record. */
  paidUsd: Big
  cashUsd: Big
  /** The funding record afterwards. */
  capitalUsd: Big
  /** The equity afterwards: the equity given less what was paid. */
  equityUsd: Big
  /** What the buy gate sees afterwards. While it is above zero the book buys nothing; it can always sell. */
  owedUsd: Big
  /** A peak or day-start baseline scaled by the same factor as the equity, so a payment is not a loss. */
  rebase: (baseline: Big) => Big
}

/**
 * Settle a book against the capital setting.
 *
 * The book owes what its funding record holds above the setting, but its sales can return no more than its
 * equity above the setting: owed = min(max(capital - setting, 0), max(equity - setting, 0)). It pays what its
 * cash allows of that. A price dip or a bad quote lowers what is owed at this mark only, never the funding
 * record: a loss against the funding is written off only once it is realised, when the book holds no position
 * after paying (its equity is then its cash, exactly), by setting the funding record to the setting.
 *
 * A mark weighs the equity differently for each purpose, so that no single quote moves money or unlocks buys:
 * it pays at `payEquityUsd` (at most `equityUsd`) and gates buys at `gateEquityUsd` less what was paid. Both
 * default to `equityUsd`, as at a save, where there are no prices.
 */
export function settleCapital(input: {
  capitalUsd: Big
  settingUsd: Big
  equityUsd: Big
  cashUsd: Big
  holdsPosition: boolean
  payEquityUsd?: Big
  gateEquityUsd?: Big
}): CapitalSettlement {
  const { settingUsd: setting, equityUsd: equity } = input
  const owedRecord = maxBig(input.capitalUsd.minus(setting), ZERO)
  const owed = minBig(owedRecord, maxBig((input.payEquityUsd ?? equity).minus(setting), ZERO))
  const paid = minBig(maxBig(input.cashUsd, ZERO), owed)
  let capital = input.capitalUsd.minus(paid)
  if (!input.holdsPosition && capital.gt(setting)) capital = setting
  const after = equity.minus(paid)
  // What is paid is at most the paying equity above the setting, and that equity is at most the equity, so the
  // equity is above zero whenever something is paid.
  const rebase = (baseline: Big) => (paid.gt(0) ? baseline.times(after).div(equity).round(18) : baseline)
  return {
    paidUsd: paid,
    cashUsd: input.cashUsd.minus(paid),
    capitalUsd: capital,
    equityUsd: after,
    owedUsd: maxBig(minBig(capital.minus(setting), maxBig((input.gateEquityUsd ?? equity).minus(paid).minus(setting), ZERO)), ZERO),
    rebase,
  }
}
