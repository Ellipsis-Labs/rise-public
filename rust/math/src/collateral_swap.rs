//! Margin projection for collateral swaps.
//!
//! A collateral swap debits one collateral asset (quote or spot) of the
//! cross-margin subaccount and credits another. The credit is subject to the
//! destination asset's caps, exactly like a deposit followed by a sync.
//!
//! [`project_collateral_swap`] returns the portfolio after both legs, crediting
//! the protected minimum output. Compute margin on the projected portfolio and
//! pass both margins to [`is_collateral_swap_allowed`] before submitting.

use crate::portfolio::{SpotCollateralInput, TraderPortfolio, TraderPortfolioMargin};
use crate::quantities::{QuoteLots, SignedQuoteLots};
use crate::risk::{MarginError, MarginState, RiskState};
use crate::spot_collateral::{SpotCollateralParams, SpotCollateralPricing, SpotPrice};
use crate::spot_collateral_caps::{
    SpotCollateralCaps, SpotCollateralHeadroomParams, attributed_spot_deposit,
};

/// One side of a collateral swap.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CollateralSwapAsset {
    /// The quote token, in quote lots.
    Quote,
    /// A spot collateral asset, by its raw asset index, in native units.
    Spot { asset_index: u32 },
}

/// A collateral swap to project.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CollateralSwap {
    pub input: CollateralSwapAsset,
    pub output: CollateralSwapAsset,
    /// Amount debited from `input`.
    pub amount_in: u64,
    /// Minimum amount credited to `output` before caps (the slippage-protected
    /// output).
    pub min_amount_out: u64,
    /// Unsettled funding of the subaccount. Funding settles before the swap,
    /// so it adds to the quote balance available as input.
    pub unsettled_funding: SignedQuoteLots,
    /// The trader's effective cap for the output asset (the `maxBalance` of
    /// its trader-state row). `None` uses the asset's default per-trader cap.
    pub output_trader_max_balance: Option<u64>,
    /// Price of the output asset when the portfolio does not yet hold it and
    /// it is priced by a perp market's index price. Ignored otherwise. `None`
    /// values the new balance at zero.
    pub output_index_price: Option<SpotPrice>,
}

/// Why a collateral swap cannot be projected.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum CollateralSwapProjectionError {
    #[error("collateral swaps are only supported on the cross-margin subaccount")]
    NotCrossMargin,
    #[error("input and output are the same asset")]
    SameAsset,
    #[error("swap amounts must be positive")]
    ZeroAmount,
    #[error("input balance {balance} is below the swap amount {amount}")]
    InsufficientBalance { balance: i128, amount: u64 },
    #[error("asset {asset_index} is not an active spot collateral")]
    UnknownAsset { asset_index: u32 },
    #[error("quote collateral would be negative after the swap")]
    NegativeQuoteCollateral,
    #[error("swap amounts overflow")]
    Overflow,
}

/// Project the portfolio after a swap that credits exactly the destination
/// cap-clamped minimum output.
///
/// `collaterals` must list the active spot collateral assets; a spot output
/// that is not listed is rejected. Only the quote collateral and spot balances
/// change; positions and orders are untouched.
pub fn project_collateral_swap(
    portfolio: &TraderPortfolio,
    swap: &CollateralSwap,
    collaterals: &[SpotCollateralParams],
) -> Result<TraderPortfolio, CollateralSwapProjectionError> {
    if portfolio.trader_subaccount_index != 0 {
        return Err(CollateralSwapProjectionError::NotCrossMargin);
    }
    if swap.input == swap.output {
        return Err(CollateralSwapProjectionError::SameAsset);
    }
    if swap.amount_in == 0 || swap.min_amount_out == 0 {
        return Err(CollateralSwapProjectionError::ZeroAmount);
    }

    let quote = i128::from(portfolio.quote_lot_collateral.as_inner());
    let funding = i128::from(swap.unsettled_funding.as_inner());
    let input_balance = match swap.input {
        CollateralSwapAsset::Quote => quote + funding,
        CollateralSwapAsset::Spot { asset_index } => portfolio
            .spot_collaterals
            .iter()
            .find(|spot| spot.asset_index == asset_index)
            .map_or(0, |spot| i128::from(spot.balance)),
    };
    if i128::from(swap.amount_in) > input_balance {
        return Err(CollateralSwapProjectionError::InsufficientBalance {
            balance: input_balance,
            amount: swap.amount_in,
        });
    }

    let credit = match swap.output {
        CollateralSwapAsset::Quote => swap.min_amount_out,
        CollateralSwapAsset::Spot { asset_index } => {
            let params = find_params(collaterals, asset_index)?;
            let trader_balance = portfolio
                .spot_collaterals
                .iter()
                .find(|spot| spot.asset_index == asset_index)
                .map_or(0, |spot| spot.balance);
            attributed_spot_deposit(
                &SpotCollateralHeadroomParams {
                    caps: SpotCollateralCaps::from(params),
                    trader_balance,
                    trader_max_balance: swap.output_trader_max_balance,
                    trader_sync_delta: 0,
                },
                swap.min_amount_out,
            )
        }
    };

    let mut next_quote = quote;
    if swap.input == CollateralSwapAsset::Quote {
        next_quote -= i128::from(swap.amount_in);
    }
    if swap.output == CollateralSwapAsset::Quote {
        next_quote += i128::from(credit);
        if next_quote + funding < 0 {
            return Err(CollateralSwapProjectionError::NegativeQuoteCollateral);
        }
    }

    let mut projected = portfolio.clone();
    projected.quote_lot_collateral = SignedQuoteLots::new(
        i64::try_from(next_quote).map_err(|_| CollateralSwapProjectionError::Overflow)?,
    );
    if let CollateralSwapAsset::Spot { asset_index } = swap.input
        && let Some(spot) = projected
            .spot_collaterals
            .iter_mut()
            .find(|spot| spot.asset_index == asset_index)
    {
        spot.balance -= swap.amount_in;
    }
    if let CollateralSwapAsset::Spot { asset_index } = swap.output {
        match projected
            .spot_collaterals
            .iter_mut()
            .find(|spot| spot.asset_index == asset_index)
        {
            Some(spot) => {
                spot.balance = spot
                    .balance
                    .checked_add(credit)
                    .ok_or(CollateralSwapProjectionError::Overflow)?;
            }
            None => {
                let params = find_params(collaterals, asset_index)?;
                projected.spot_collaterals.push(new_spot_input(
                    params,
                    credit,
                    swap.output_index_price,
                )?);
            }
        }
    }
    Ok(projected)
}

fn find_params(
    collaterals: &[SpotCollateralParams],
    asset_index: u32,
) -> Result<&SpotCollateralParams, CollateralSwapProjectionError> {
    collaterals
        .iter()
        .find(|params| params.asset_index == asset_index)
        .ok_or(CollateralSwapProjectionError::UnknownAsset { asset_index })
}

fn new_spot_input(
    params: &SpotCollateralParams,
    balance: u64,
    index_price: Option<SpotPrice>,
) -> Result<SpotCollateralInput, CollateralSwapProjectionError> {
    let (perp_symbol, price) = match &params.pricing {
        SpotCollateralPricing::Perp { symbol } => (Some(symbol.clone()), index_price),
        SpotCollateralPricing::Oracle(price) => (None, Some(*price)),
    };
    let overflow = |_| CollateralSwapProjectionError::Overflow;
    Ok(SpotCollateralInput {
        asset_index: params.asset_index,
        symbol: params.symbol.clone(),
        perp_symbol,
        price,
        balance,
        decimals: u8::try_from(params.decimals).map_err(overflow)?,
        max_global_balance: params.max_global_balance,
        min_margin_discount_bps: u16::try_from(params.min_margin_discount.as_inner())
            .map_err(overflow)?,
        max_margin_discount_bps: u16::try_from(params.max_margin_discount.as_inner())
            .map_err(overflow)?,
    })
}

/// The margin figures a state transition compares.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MarginTransitionState {
    pub effective_collateral: SignedQuoteLots,
    pub initial_margin: QuoteLots,
    pub risk_state: RiskState,
}

/// Whether moving from `before` to `after` is allowed by the protocol's
/// margin-state transition rules.
///
/// - From underwater: initial margin must not grow, and the account must leave
///   underwater or not lose effective collateral.
/// - Into underwater, or out of zero-collateral-with-no-positions: rejected.
/// - From healthy: must stay healthy.
/// - From unhealthy to unhealthy: initial margin must not grow and the ratio of
///   effective collateral to initial margin must not fall.
pub fn is_margin_transition_allowed(
    before: &MarginTransitionState,
    after: &MarginTransitionState,
) -> bool {
    let pre_ec = i128::from(before.effective_collateral.as_inner());
    let pre_im = i128::from(before.initial_margin.as_inner());
    let post_ec = i128::from(after.effective_collateral.as_inner());
    let post_im = i128::from(after.initial_margin.as_inner());

    match (before.risk_state, after.risk_state) {
        (RiskState::Underwater, post) => {
            post_im <= pre_im && (post != RiskState::Underwater || post_ec >= pre_ec)
        }
        (_, RiskState::Underwater) => false,
        (RiskState::ZeroCollateralNoPositions, _) => false,
        (_, RiskState::ZeroCollateralNoPositions) => true,
        (RiskState::Healthy, post) => post == RiskState::Healthy,
        (_, RiskState::Healthy) => true,
        _ => {
            post_im <= pre_im
                && !(post_ec == 0 && post_im > 0)
                && pre_im * post_ec >= post_im * pre_ec
        }
    }
}

/// The margin state a swap is checked against: withdrawal effective
/// collateral (quote collateral, withdrawal-discounted PnL and unsettled
/// funding) plus discounted spot collateral, against the initial margin.
pub fn collateral_swap_margin_state(
    margin: &TraderPortfolioMargin,
) -> Result<MarginTransitionState, MarginError> {
    let effective_collateral = margin
        .effective_collateral_for_withdrawals()
        .checked_add(margin.discounted_spot_collateral().checked_as_signed()?)
        .ok_or(MarginError::Overflow)?;
    let initial_margin = margin.margin.initial_margin;
    Ok(MarginTransitionState {
        effective_collateral,
        initial_margin,
        risk_state: MarginState::new(initial_margin, effective_collateral).risk_state()?,
    })
}

/// Whether a swap from `before` to `after` (margin of the projected
/// portfolio) passes the protocol's checks: the margin-state transition rule
/// on [`collateral_swap_margin_state`], and the locked-deposit reserve, which
/// must remain withdrawable after both legs. Funding settles first, and each
/// market's funding loss consumes the reserve.
pub fn is_collateral_swap_allowed(
    before: &TraderPortfolioMargin,
    after: &TraderPortfolioMargin,
) -> Result<bool, MarginError> {
    let funding_losses: i128 = before
        .positions
        .values()
        .map(|market| i128::from(market.margin.unsettled_funding.as_inner()).min(0))
        .sum();
    let remaining_lock = i128::from(before.locked_deposit_remaining.as_inner()) + funding_losses;
    let withdrawable = i128::from(after.calculate_withdrawable_collateral_pre_lock()?);
    Ok(withdrawable >= remaining_lock
        && is_margin_transition_allowed(
            &collateral_swap_margin_state(before)?,
            &collateral_swap_margin_state(after)?,
        ))
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;
    use crate::margin::MarketMargin;
    use crate::portfolio::SpotCollateralMargin;
    use crate::quantities::{BasisPoints, QuoteLotsPerBaseLotPerTick, Ticks};

    const SOL: u32 = 0xFFFF_0000;
    const SPL: u32 = 0xFFFE_0001;

    fn sol_input(balance: u64) -> SpotCollateralInput {
        SpotCollateralInput {
            asset_index: SOL,
            symbol: "SOL".to_string(),
            perp_symbol: Some("SOL".to_string()),
            price: None,
            balance,
            decimals: 9,
            max_global_balance: 100_000_000_000,
            min_margin_discount_bps: 500,
            max_margin_discount_bps: 1_000,
        }
    }

    fn collaterals() -> Vec<SpotCollateralParams> {
        let params = |asset_index, symbol: &str, pricing, max_per_trader| SpotCollateralParams {
            asset_index,
            symbol: symbol.to_string(),
            pricing,
            decimals: 6,
            max_per_trader_balance: max_per_trader,
            max_global_balance: 100_000_000_000,
            curr_global_balance: 0,
            min_margin_discount: BasisPoints::new(500),
            max_margin_discount: BasisPoints::new(1_000),
        };
        let mut sol = params(
            SOL,
            "SOL",
            SpotCollateralPricing::Perp {
                symbol: "SOL".to_string(),
            },
            2_050_000_000,
        );
        sol.decimals = 9;
        vec![
            sol,
            params(
                SPL,
                "TKN",
                SpotCollateralPricing::Oracle(SpotPrice {
                    ticks: Ticks::new(100),
                    tick_size: QuoteLotsPerBaseLotPerTick::new(1),
                    base_lot_decimals: 0,
                }),
                3_000,
            ),
        ]
    }

    fn portfolio(quote: i64) -> TraderPortfolio {
        TraderPortfolio {
            quote_lot_collateral: SignedQuoteLots::new(quote),
            spot_collaterals: vec![sol_input(2_000_000_000)],
            ..Default::default()
        }
    }

    fn swap(
        input: CollateralSwapAsset,
        output: CollateralSwapAsset,
        amount_in: u64,
    ) -> CollateralSwap {
        CollateralSwap {
            input,
            output,
            amount_in,
            min_amount_out: 100,
            unsettled_funding: SignedQuoteLots::ZERO,
            output_trader_max_balance: None,
            output_index_price: None,
        }
    }

    const QUOTE: CollateralSwapAsset = CollateralSwapAsset::Quote;
    const SOL_ASSET: CollateralSwapAsset = CollateralSwapAsset::Spot { asset_index: SOL };
    const SPL_ASSET: CollateralSwapAsset = CollateralSwapAsset::Spot { asset_index: SPL };

    #[test]
    fn isolated_subaccounts_cannot_swap() {
        let mut isolated = portfolio(1_000_000);
        isolated.trader_subaccount_index = 3;
        assert_eq!(
            project_collateral_swap(&isolated, &swap(QUOTE, SOL_ASSET, 1), &collaterals()).err(),
            Some(CollateralSwapProjectionError::NotCrossMargin)
        );
    }

    #[test]
    fn input_above_the_balance_is_rejected() {
        assert!(matches!(
            project_collateral_swap(
                &portfolio(1_000_000),
                &swap(SOL_ASSET, QUOTE, 2_000_000_001),
                &collaterals()
            )
            .err(),
            Some(CollateralSwapProjectionError::InsufficientBalance { .. })
        ));
        // Funding settles first, so a funding debt shrinks the quote input.
        let mut quote_in = swap(QUOTE, SOL_ASSET, 1_000_000);
        quote_in.unsettled_funding = SignedQuoteLots::new(-100);
        assert_eq!(
            project_collateral_swap(&portfolio(1_000_000), &quote_in, &collaterals()).err(),
            Some(CollateralSwapProjectionError::InsufficientBalance {
                balance: 999_900,
                amount: 1_000_000,
            })
        );
    }

    #[test]
    fn a_swap_into_quote_cannot_leave_quote_collateral_negative() {
        assert_eq!(
            project_collateral_swap(&portfolio(-500), &swap(SOL_ASSET, QUOTE, 1), &collaterals())
                .err(),
            Some(CollateralSwapProjectionError::NegativeQuoteCollateral)
        );
    }

    #[test]
    fn the_output_credit_is_clamped_to_the_destination_cap() {
        let mut quote_to_sol = swap(QUOTE, SOL_ASSET, 400_000);
        quote_to_sol.min_amount_out = 100_000_000;
        let projected =
            project_collateral_swap(&portfolio(1_000_000), &quote_to_sol, &collaterals()).unwrap();
        assert_eq!(
            projected.quote_lot_collateral,
            SignedQuoteLots::new(600_000)
        );
        // Headroom is 2.05 SOL - 2 SOL.
        assert_eq!(projected.spot_collaterals[0].balance, 2_050_000_000);

        let mut sol_to_spl = swap(SOL_ASSET, SPL_ASSET, 1_000_000_000);
        sol_to_spl.min_amount_out = 5_000;
        let projected =
            project_collateral_swap(&portfolio(1_000_000), &sol_to_spl, &collaterals()).unwrap();
        assert_eq!(projected.spot_collaterals[0].balance, 1_000_000_000);
        let spl = &projected.spot_collaterals[1];
        assert_eq!((spl.asset_index, spl.balance), (SPL, 3_000));
        assert_eq!(spl.price.map(|price| price.ticks), Some(Ticks::new(100)));
    }

    fn state(ec: i64, im: u64) -> MarginTransitionState {
        let effective_collateral = SignedQuoteLots::new(ec);
        let initial_margin = QuoteLots::new(im);
        MarginTransitionState {
            effective_collateral,
            initial_margin,
            risk_state: MarginState::new(initial_margin, effective_collateral)
                .risk_state()
                .unwrap(),
        }
    }

    #[test]
    fn healthy_accounts_must_stay_healthy() {
        assert!(!is_margin_transition_allowed(
            &state(200, 100),
            &state(90, 100)
        ));
        assert!(is_margin_transition_allowed(
            &state(200, 100),
            &state(100, 100)
        ));
    }

    #[test]
    fn unhealthy_accounts_must_not_worsen_their_ratio() {
        assert!(is_margin_transition_allowed(
            &state(50, 100),
            &state(60, 100)
        ));
        assert!(!is_margin_transition_allowed(
            &state(50, 100),
            &state(40, 100)
        ));
        // A smaller requirement with proportionally less collateral keeps the
        // ratio: 50/100 -> 25/50.
        assert!(is_margin_transition_allowed(
            &state(50, 100),
            &state(25, 50)
        ));
        assert!(!is_margin_transition_allowed(
            &state(50, 100),
            &state(-1, 100)
        ));
    }

    #[test]
    fn underwater_accounts_must_not_lose_collateral_or_add_margin() {
        assert!(is_margin_transition_allowed(
            &state(-10, 100),
            &state(-5, 100)
        ));
        assert!(!is_margin_transition_allowed(
            &state(-10, 100),
            &state(-20, 100)
        ));
        assert!(!is_margin_transition_allowed(
            &state(-10, 100),
            &state(-5, 110)
        ));
        assert!(is_margin_transition_allowed(
            &state(-10, 100),
            &state(50, 100)
        ));
    }

    fn margin(quote: i64, spot_discounted: u64, locked: u64) -> TraderPortfolioMargin {
        let mut margin = TraderPortfolioMargin {
            quote_lot_collateral: SignedQuoteLots::new(quote),
            locked_deposit_remaining: QuoteLots::new(locked),
            ..Default::default()
        };
        margin.margin.initial_margin = QuoteLots::new(500);
        margin.margin.initial_margin_for_withdrawals = QuoteLots::new(500);
        if spot_discounted > 0 {
            margin.spot_collaterals.push(SpotCollateralMargin {
                asset_index: SOL,
                symbol: "SOL".to_string(),
                pricing_market_symbol: None,
                balance: 1,
                native_units_per_base_lot: 1,
                retained_bps: BasisPoints::new(10_000),
                notional: QuoteLots::new(spot_discounted),
                discounted: QuoteLots::new(spot_discounted),
            });
        }
        margin
    }

    #[test]
    fn swaps_must_keep_the_locked_reserve_withdrawable() {
        // After the swap 400 quote + 300 spot against 500 leaves 200
        // withdrawable.
        let after = margin(400, 300, 0);
        assert!(!is_collateral_swap_allowed(&margin(1_000, 0, 250), &after).unwrap());
        assert!(is_collateral_swap_allowed(&margin(1_000, 0, 150), &after).unwrap());

        // A 100 funding loss consumes the reserve before the check.
        let mut before = margin(1_000, 0, 250);
        let mut market = MarketMargin {
            position: None,
            limit_orders: Vec::new(),
            margin: Default::default(),
        };
        market.margin.unsettled_funding = SignedQuoteLots::new(-100);
        before.positions = HashMap::from([("SOL".to_string(), market)]);
        assert!(is_collateral_swap_allowed(&before, &after).unwrap());
    }

    #[test]
    fn swaps_cannot_make_a_healthy_account_unhealthy() {
        assert!(!is_collateral_swap_allowed(&margin(1_000, 0, 0), &margin(400, 50, 0)).unwrap());
    }
}
