//! Spot collateral cap arithmetic.
//!
//! Spot collateral is credited by the permissionless `SyncNative` / `SyncSpot`
//! instructions, which reconcile the trader's *accounted* balance against the
//! lamports in the trader account (native SOL, above the rent floor) or the
//! tokens in the trader wallet PDA's custody ATA (SPL assets).
//!
//! An upward sync is **clamped, not rejected**:
//!
//! ```text
//! credit = min(requested - accounted,
//!              trader_max_balance - accounted,
//!              max_global_balance - curr_global_balance)
//! ```
//!
//! Units the clamp leaves over stay in the account as uncounted excess with no
//! margin value. Size deposits with [`spot_collateral_headroom`] so nothing
//! lands uncounted, and report credits with [`attributed_spot_deposit`].

use crate::spot_collateral::SpotCollateralParams;

/// The cap fields of one spot collateral asset, in native units.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpotCollateralCaps {
    /// Default per-trader cap; a trader-specific cap may raise it.
    pub max_per_trader_balance: u64,
    /// Exchange-wide cap.
    pub max_global_balance: u64,
    /// Current balance across all traders.
    pub curr_global_balance: u64,
}

impl From<&SpotCollateralParams> for SpotCollateralCaps {
    fn from(params: &SpotCollateralParams) -> Self {
        Self {
            max_per_trader_balance: params.max_per_trader_balance,
            max_global_balance: params.max_global_balance,
            curr_global_balance: params.curr_global_balance,
        }
    }
}

/// One trader's position against an asset's caps.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpotCollateralHeadroomParams {
    pub caps: SpotCollateralCaps,
    /// The trader's accounted balance of the asset, in native units.
    pub trader_balance: u64,
    /// The trader's effective per-trader cap (the `maxBalance` of the asset's
    /// trader-state row). `None` uses
    /// [`SpotCollateralCaps::max_per_trader_balance`].
    pub trader_max_balance: Option<u64>,
    /// Signed reconciliation delta from [`native_sol_sync_delta_lamports`] or
    /// [`spot_sync_delta`]. Positive excess is credited before any new
    /// deposit; a negative deficit is refilled by a deposit before anything is
    /// credited. Zero means the account is exactly reconciled.
    pub trader_sync_delta: i128,
}

/// The signed change the next `SyncNative` would apply before any new deposit:
/// `account_balance - accounted - rent_exempt_minimum`. Negative when the rent
/// floor grew past the accounted balance.
pub fn native_sol_sync_delta_lamports(
    account_balance_lamports: u64,
    accounted_lamports: u64,
    rent_exempt_minimum_lamports: u64,
) -> i128 {
    i128::from(account_balance_lamports)
        - i128::from(accounted_lamports)
        - i128::from(rent_exempt_minimum_lamports)
}

/// Uncounted excess lamports in the trader account: the positive part of
/// [`native_sol_sync_delta_lamports`]. Pass the signed delta, not this value,
/// to the deposit helpers.
pub fn native_sol_unaccounted_lamports(
    account_balance_lamports: u64,
    accounted_lamports: u64,
    rent_exempt_minimum_lamports: u64,
) -> u64 {
    clamp_to_u64(native_sol_sync_delta_lamports(
        account_balance_lamports,
        accounted_lamports,
        rent_exempt_minimum_lamports,
    ))
}

/// The signed change the next `SyncSpot` would apply before any new deposit:
/// `custody_amount - accounted_amount`.
pub fn spot_sync_delta(custody_amount: u64, accounted_amount: u64) -> i128 {
    i128::from(custody_amount) - i128::from(accounted_amount)
}

/// How many additional native units can be deposited before any of them land
/// uncounted, against both the per-trader and the global cap.
pub fn spot_collateral_headroom(params: &SpotCollateralHeadroomParams) -> u64 {
    let excess = params.trader_sync_delta.max(0);
    let deficit = params.trader_sync_delta.saturating_neg().max(0);
    let (per_trader, global) = cap_room(params);
    let room = per_trader
        .saturating_sub(excess)
        .max(0)
        .min(global.saturating_sub(excess).max(0));
    clamp_to_u64(room.saturating_add(deficit))
}

/// Of `deposit_amount`, how many units the next sync credits. Pre-existing
/// excess is credited first and a deficit absorbs deposited units before any
/// are credited.
pub fn attributed_spot_deposit(params: &SpotCollateralHeadroomParams, deposit_amount: u64) -> u64 {
    let (per_trader, global) = cap_room(params);
    let requested = params
        .trader_sync_delta
        .saturating_add(i128::from(deposit_amount))
        .max(0);
    let credit = requested.min(per_trader.max(0)).min(global.max(0));
    clamp_to_u64(credit.saturating_sub(params.trader_sync_delta.max(0)))
}

fn cap_room(params: &SpotCollateralHeadroomParams) -> (i128, i128) {
    let caps = params.caps;
    let trader_cap = params
        .trader_max_balance
        .unwrap_or(caps.max_per_trader_balance);
    (
        i128::from(trader_cap) - i128::from(params.trader_balance),
        i128::from(caps.max_global_balance) - i128::from(caps.curr_global_balance),
    )
}

fn clamp_to_u64(value: i128) -> u64 {
    u64::try_from(value.max(0)).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(curr_global: u64, trader_sync_delta: i128) -> SpotCollateralHeadroomParams {
        SpotCollateralHeadroomParams {
            caps: SpotCollateralCaps {
                max_per_trader_balance: 100,
                max_global_balance: 1_000,
                curr_global_balance: curr_global,
            },
            trader_balance: 30,
            trader_max_balance: None,
            trader_sync_delta,
        }
    }

    #[test]
    fn headroom_is_bound_by_the_tighter_cap() {
        assert_eq!(spot_collateral_headroom(&params(950, 0)), 50);
        assert_eq!(spot_collateral_headroom(&params(0, 0)), 70);
    }

    #[test]
    fn headroom_uses_the_trader_specific_cap() {
        let mut raised = params(0, 0);
        raised.trader_max_balance = Some(200);
        assert_eq!(spot_collateral_headroom(&raised), 170);
    }

    #[test]
    fn excess_consumes_headroom_on_both_caps() {
        // Per-trader 100 - 30 - 20 = 50; global 1000 - 950 - 20 = 30.
        assert_eq!(spot_collateral_headroom(&params(950, 20)), 30);
    }

    #[test]
    fn a_deficit_adds_to_headroom() {
        assert_eq!(spot_collateral_headroom(&params(0, -15)), 85);
    }

    #[test]
    fn a_balance_above_the_cap_has_no_headroom() {
        let mut over = params(0, 0);
        over.trader_balance = 120;
        assert_eq!(spot_collateral_headroom(&over), 0);
        assert_eq!(attributed_spot_deposit(&over, 10), 0);
    }

    #[test]
    fn excess_is_credited_before_the_new_deposit() {
        assert_eq!(attributed_spot_deposit(&params(0, 20), 40), 40);
        // The clamp to 70 leaves 70 - 20 = 50 of the 60 deposited.
        assert_eq!(attributed_spot_deposit(&params(0, 20), 60), 50);
    }

    #[test]
    fn a_deficit_absorbs_deposited_units_first() {
        assert_eq!(attributed_spot_deposit(&params(0, -15), 10), 0);
        assert_eq!(attributed_spot_deposit(&params(0, -15), 25), 10);
    }

    /// `trader_sync_delta` is caller input; extreme values must clamp
    /// instead of overflowing.
    #[test]
    fn extreme_sync_deltas_clamp_instead_of_overflowing() {
        assert_eq!(spot_collateral_headroom(&params(0, i128::MIN)), u64::MAX);
        assert_eq!(spot_collateral_headroom(&params(0, i128::MAX)), 0);
        assert_eq!(attributed_spot_deposit(&params(0, i128::MIN), u64::MAX), 0);
        assert_eq!(attributed_spot_deposit(&params(0, i128::MAX), u64::MAX), 0);
    }

    #[test]
    fn native_sol_delta_subtracts_the_rent_floor() {
        assert_eq!(
            native_sol_sync_delta_lamports(2_000_000, 500_000, 1_000_000),
            500_000
        );
        assert_eq!(
            native_sol_sync_delta_lamports(2_000_000, 500_000, 1_600_000),
            -100_000
        );
        assert_eq!(
            native_sol_unaccounted_lamports(2_000_000, 500_000, 1_600_000),
            0
        );
        assert_eq!(spot_sync_delta(5, 8), -3);
    }
}
