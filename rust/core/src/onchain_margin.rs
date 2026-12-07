//! Margin inputs read directly from on-chain accounts.
//!
//! These helpers let a client value spot collateral and compute margin from
//! the global configuration and perp asset map fetched over RPC, instead of
//! the `exchange` websocket channel or `/v1/collateral/assets`. Perp mark and
//! index prices are not stored in those accounts in precomputed form, so live
//! prices still come from `marketStatsV2` (or `market`) updates applied to
//! [`PhoenixMetadata`].

use phoenix_rise_accounts::PhoenixAccountDecodeError;
use phoenix_rise_accounts::global_config::GlobalConfig;
use phoenix_rise_accounts::perp_asset_map::PerpAssetMap;
use phoenix_rise_accounts::spot_collateral::SpotCollateralMetadata;
use phoenix_rise_api::{SpotCollateralSource, SpotCollateralSources};
use phoenix_rise_math::{
    BaseLots, BasisPoints, LimitOrder, NATIVE_SOL_ASSET_INDEX, Side, SpotCollateralParams,
    SpotCollateralPricing, Ticks, TraderPortfolio,
};
use solana_pubkey::Pubkey;

use crate::PhoenixMetadata;
use crate::trader_snapshot::TraderSnapshot;

/// Symbol of native SOL spot collateral.
const NATIVE_SOL_SYMBOL: &str = "SOL";

/// Spot collateral margin parameters for every active asset: native SOL from
/// the global configuration and SPL assets from the perp asset map.
///
/// `resolve_perp_symbol` maps a perp asset id to its market symbol, for
/// assets priced by a perp market's index price; [`perp_symbol_resolver`]
/// builds one from [`PhoenixMetadata`]. An asset whose pricing market cannot
/// be resolved, whose oracle price scale is unset, whose oracle stale
/// threshold is zero, or whose discount curve is out of bounds is skipped, so
/// it values at zero.
///
/// The returned `curr_global_balance` values are as of the fetched slot; pair
/// with `spotCollateralStats` (or refetch) to keep cap headroom current.
pub fn spot_collateral_params_from_on_chain(
    global_config: &GlobalConfig,
    perp_asset_map: &PerpAssetMap<'_>,
    resolve_perp_symbol: impl Fn(u32) -> Option<String>,
) -> Result<Vec<SpotCollateralParams>, PhoenixAccountDecodeError> {
    Ok(
        spot_collateral_sources_from_on_chain(global_config, perp_asset_map, resolve_perp_symbol)?
            .sources
            .into_iter()
            .map(|source| source.params)
            .collect(),
    )
}

/// [`spot_collateral_params_from_on_chain`] plus each SPL asset's mint, the
/// slot of each standalone oracle price, and the assets whose standalone
/// oracle is disabled, for [`PhoenixMetadata::set_spot_collateral_sources`].
/// With the mints set, transaction builders can resolve SPL spot collateral by
/// asset index.
pub fn spot_collateral_sources_from_on_chain(
    global_config: &GlobalConfig,
    perp_asset_map: &PerpAssetMap<'_>,
    resolve_perp_symbol: impl Fn(u32) -> Option<String>,
) -> Result<SpotCollateralSources, PhoenixAccountDecodeError> {
    let mut sources = SpotCollateralSources::default();
    add_source(
        &mut sources,
        NATIVE_SOL_ASSET_INDEX,
        NATIVE_SOL_SYMBOL,
        global_config.native_sol_spot_metadata(),
        &resolve_perp_symbol,
    );
    for asset in perp_asset_map.spot_collaterals() {
        let asset = asset?;
        add_source(
            &mut sources,
            asset.asset_index,
            asset.symbol.as_str(),
            &asset.metadata,
            &resolve_perp_symbol,
        );
    }
    Ok(sources)
}

fn add_source(
    sources: &mut SpotCollateralSources,
    asset_index: u32,
    symbol: &str,
    metadata: &SpotCollateralMetadata,
    resolve_perp_symbol: &impl Fn(u32) -> Option<String>,
) {
    if metadata.get_asset_id().is_none()
        && metadata
            .oracle_price()
            .is_some_and(|oracle| oracle.stale_threshold_slots() == 0)
    {
        sources.disabled_oracle_assets.push(asset_index);
    }
    sources.sources.extend(source_from_metadata(
        asset_index,
        symbol,
        metadata,
        resolve_perp_symbol,
    ));
}

fn source_from_metadata(
    asset_index: u32,
    symbol: &str,
    metadata: &SpotCollateralMetadata,
    resolve_perp_symbol: &impl Fn(u32) -> Option<String>,
) -> Option<SpotCollateralSource> {
    let params = params_from_metadata(asset_index, symbol, metadata, resolve_perp_symbol)?;
    let mint_address = metadata.mint_address();
    let mint = (asset_index != NATIVE_SOL_ASSET_INDEX && mint_address != [0; 32])
        .then(|| Pubkey::new_from_array(mint_address).to_string());
    let oracle_last_update_slot = match params.pricing {
        SpotCollateralPricing::Oracle(_) => metadata
            .oracle_price()
            .map(|oracle| oracle.last_update_slot()),
        SpotCollateralPricing::Perp { .. } => None,
    };
    Some(SpotCollateralSource {
        params,
        mint,
        oracle_last_update_slot,
    })
}

/// Resolve perp asset ids to market symbols through `metadata`'s markets.
pub fn perp_symbol_resolver(metadata: &PhoenixMetadata) -> impl Fn(u32) -> Option<String> + '_ {
    |asset_id| {
        metadata
            .exchange()
            .markets
            .values()
            .find(|market| market.asset_id == asset_id)
            .map(|market| market.symbol.clone())
    }
}

fn params_from_metadata(
    asset_index: u32,
    symbol: &str,
    metadata: &SpotCollateralMetadata,
    resolve_perp_symbol: &impl Fn(u32) -> Option<String>,
) -> Option<SpotCollateralParams> {
    if !metadata.is_active() || !metadata.discounts_in_bounds() {
        return None;
    }
    let pricing = match metadata.get_asset_id() {
        Some(perp_asset_id) => SpotCollateralPricing::Perp {
            symbol: resolve_perp_symbol(perp_asset_id)?,
        },
        None => {
            let oracle = metadata.oracle_price()?;
            // On-chain, a zero stale threshold means the price never values
            // collateral.
            if oracle.stale_threshold_slots() == 0 {
                return None;
            }
            SpotCollateralPricing::Oracle(oracle.price()?)
        }
    };
    Some(SpotCollateralParams {
        asset_index,
        symbol: symbol.to_string(),
        pricing,
        decimals: metadata.decimals(),
        max_per_trader_balance: metadata.max_per_trader_balance(),
        max_global_balance: metadata.max_global_balance(),
        curr_global_balance: metadata.curr_global_balance(),
        min_margin_discount: BasisPoints::new(u64::from(metadata.min_margin_discount().as_inner())),
        max_margin_discount: BasisPoints::new(u64::from(metadata.max_margin_discount().as_inner())),
    })
}

impl TraderSnapshot {
    /// Build a margin portfolio from this on-chain snapshot.
    ///
    /// Positions are keyed by the market symbol `metadata` maps their perp
    /// asset id to. A non-zero position or resting orders in a market
    /// `metadata` does not know are keyed by `asset:{asset_id}`, so
    /// [`TraderPortfolio::compute_margin`] fails with `MarketNotFound` instead
    /// of understating margin. Spot collateral is valued with `metadata`'s spot
    /// collateral parameters and prices (see
    /// [`PhoenixMetadata::spot_collateral_input`]).
    ///
    /// Resting orders are represented per side by their totals at the best
    /// resting price, the same aggregate the program uses for order margin;
    /// individual orders are not part of the snapshot. A cold trader has no
    /// resting orders.
    pub fn to_trader_portfolio(&self, metadata: &PhoenixMetadata) -> TraderPortfolio {
        let header = self.header();
        let mut builder = TraderPortfolio::builder()
            .authority(phoenix_rise_math::PortfolioPubkey::new_from_array(
                header.authority,
            ))
            .trader_pda_index(header.trader_pda_index)
            .trader_subaccount_index(header.trader_subaccount_index)
            .quote_lot_collateral(self.state().quote_lot_collateral)
            .locked_deposit_remaining(phoenix_rise_math::QuoteLots::new(
                self.locked_deposit()
                    .map_or(0, |lock| lock.remaining_quote_lots()),
            ));

        let symbol_for = |asset_id: u64| {
            u32::try_from(asset_id)
                .ok()
                .and_then(perp_symbol_resolver(metadata))
        };
        for entry in self.positions() {
            let Ok(position) = entry.position.try_to_math_position() else {
                continue;
            };
            let symbol = match symbol_for(entry.asset_id) {
                Some(symbol) => symbol,
                None if position.base_lot_position.as_inner() == 0 => continue,
                None => unknown_market_symbol(entry.asset_id),
            };
            builder = builder.position(symbol, position);
        }
        for (id, active) in self.active_positions() {
            let asset_id = u64::from(id.asset_id());
            let symbol = symbol_for(asset_id).unwrap_or_else(|| unknown_market_symbol(asset_id));
            let orders = aggregate_resting_orders(
                active.lowest_ask,
                active.total_non_reduce_only_ask_base_lots,
                active.total_reduce_only_ask_base_lots,
                active.highest_bid,
                active.total_non_reduce_only_bid_base_lots,
                active.total_reduce_only_bid_base_lots,
            );
            if !orders.is_empty() {
                builder = builder.limit_orders(symbol, orders);
            }
        }
        for spot in self.spot_collaterals() {
            if let Some(input) = metadata.spot_collateral_input(spot.asset_index, spot.balance) {
                builder = builder.spot_collateral(input);
            }
        }
        builder.build()
    }
}

/// Placeholder symbol for a perp asset id that [`PhoenixMetadata`] has no
/// market for. No market has this symbol, so margin computation over it fails.
fn unknown_market_symbol(asset_id: u64) -> String {
    format!("asset:{asset_id}")
}

fn aggregate_resting_orders(
    lowest_ask: u32,
    non_reduce_only_asks: u32,
    reduce_only_asks: u32,
    highest_bid: u32,
    non_reduce_only_bids: u32,
    reduce_only_bids: u32,
) -> Vec<LimitOrder> {
    [
        (Side::Ask, lowest_ask, non_reduce_only_asks, false),
        (Side::Ask, lowest_ask, reduce_only_asks, true),
        (Side::Bid, highest_bid, non_reduce_only_bids, false),
        (Side::Bid, highest_bid, reduce_only_bids, true),
    ]
    .into_iter()
    .filter(|(_, price, size, _)| *price != 0 && *size != 0)
    .enumerate()
    .map(|(sequence, (side, price, size, reduce_only))| LimitOrder {
        price: Ticks::new(u64::from(price)),
        side,
        order_sequence_number: sequence as u64,
        base_lot_size: BaseLots::new(u64::from(size)),
        initial_trade_size: BaseLots::new(u64::from(size)),
        reduce_only,
        is_stop_loss: false,
    })
    .collect()
}

#[cfg(test)]
mod tests {
    use phoenix_rise_accounts::spot_collateral::SPOT_COLLATERAL_FLAG_IS_ACTIVE;

    use super::*;

    fn oracle_priced_metadata(stale_threshold_slots: u64) -> SpotCollateralMetadata {
        let mut bytes = [0u8; 320];
        bytes[32..36].copy_from_slice(&9u32.to_le_bytes()); // decimals
        bytes[40..48].copy_from_slice(&1_000u64.to_le_bytes()); // max per trader
        bytes[48..56].copy_from_slice(&1_000u64.to_le_bytes()); // max global
        bytes[104] = SPOT_COLLATERAL_FLAG_IS_ACTIVE;
        bytes[128..136].copy_from_slice(&150u64.to_le_bytes()); // oracle ticks
        bytes[176..184].copy_from_slice(&stale_threshold_slots.to_le_bytes());
        bytes[184..192].copy_from_slice(&1u64.to_le_bytes()); // tick size
        bytemuck::pod_read_unaligned(&bytes)
    }

    /// RPC-loaded SPL assets need their mint for transaction builders, and
    /// the oracle slot so older `spotCollateralStats` quotes do not win.
    #[test]
    fn on_chain_source_carries_spl_mint_and_oracle_slot() {
        let mut metadata = oracle_priced_metadata(25);
        let mut bytes = bytemuck::bytes_of(&metadata).to_vec();
        bytes[..32].copy_from_slice(&[3; 32]);
        bytes[120..128].copy_from_slice(&77u64.to_le_bytes()); // oracle slot
        metadata = bytemuck::pod_read_unaligned(&bytes);

        let source = source_from_metadata(0xFFFE_0001, "JUP", &metadata, &|_| None).unwrap();
        assert_eq!(
            source.mint,
            Some(Pubkey::new_from_array([3; 32]).to_string())
        );
        assert_eq!(source.oracle_last_update_slot, Some(77));
        let sol = source_from_metadata(NATIVE_SOL_ASSET_INDEX, "SOL", &metadata, &|_| None);
        assert_eq!(sol.unwrap().mint, None);
    }

    /// The program never values collateral with an oracle whose stale
    /// threshold is zero; valuing it client-side would overstate margin.
    #[test]
    fn oracle_with_zero_stale_threshold_values_nothing() {
        let no_perp = |_| None;
        assert!(params_from_metadata(7, "X", &oracle_priced_metadata(0), &no_perp).is_none());
        let params = params_from_metadata(7, "X", &oracle_priced_metadata(25), &no_perp).unwrap();
        assert!(matches!(params.pricing, SpotCollateralPricing::Oracle(_)));
    }

    /// The RPC refresh must report a zero-threshold oracle as disabled, not
    /// just omit it; otherwise a later thresholdless `exchange` registry
    /// update prices it again.
    #[test]
    fn on_chain_sources_list_zero_threshold_oracles_as_disabled() {
        let mut sources = SpotCollateralSources::default();
        add_source(&mut sources, 7, "X", &oracle_priced_metadata(0), &|_| None);
        add_source(&mut sources, 8, "Y", &oracle_priced_metadata(25), &|_| None);
        assert_eq!(sources.disabled_oracle_assets, vec![7]);
        assert_eq!(
            sources
                .sources
                .iter()
                .map(|source| source.params.asset_index)
                .collect::<Vec<_>>(),
            vec![8]
        );
    }
}
