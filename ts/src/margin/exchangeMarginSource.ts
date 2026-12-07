import type {
  ExchangeMarketSnapshot,
  ExchangeSnapshotView,
} from "@/api/exchange/types";
import type { LatestMarketsStatsResponse } from "@/api/markets/types";
import { projectPhoenixMarket } from "@/exchange-cache/projectedMarket";
import type { MarketSummary } from "@/types";
import type {
  MarginClientWithMarketsProperty,
  MarketPriceSource,
} from "./marketParamsStore";

const ZERO_AMOUNT = { value: 0, decimals: 0, ui: "0" };

/**
 * The margin-relevant view of an exchange snapshot market: units, leverage
 * tiers, risk factors, and the isolated-only flag. Open interest, liquidation
 * size, and funding fields are not part of the snapshot and are zero.
 */
export const marketSummaryFromExchangeMarket = (
  market: ExchangeMarketSnapshot
): MarketSummary => {
  const projected = projectPhoenixMarket(market);
  return {
    symbol: projected.symbol,
    assetId: projected.assetId,
    marketStatus: projected.marketStatus,
    units: projected.units,
    fees: projected.fees,
    openInterest: ZERO_AMOUNT,
    openInterestCap: ZERO_AMOUNT,
    leverageTiers: [...projected.leverageTiers],
    fundingIntervalInSlots: 0,
    fundingPeriodInSlots: 0,
    fundingStartIntervalSlot: 0,
    cumulativeFundingRate: 0,
    maxLiquidationSize: ZERO_AMOUNT,
    riskFactors: projected.riskFactors,
    isolatedOnly: projected.isolatedOnly,
  };
};

/**
 * A `MarginMarketParamsStore` client backed by exchange metadata (the
 * `exchange` stream, the API snapshot, or RPC): markets and the spot
 * collateral registry come from the exchange snapshot, with no per-market HTTP
 * calls. Each refresh waits for `exchange.ready()` and then reads
 * `exchange.snapshot()` when given, so refreshes see live updates rather than
 * the first snapshot. Pair it with a `priceSource`, such as
 * `latestMarketStatsPriceSource`, since the snapshot carries no prices.
 */
export const createExchangeMarginClient = (exchange: {
  ready(): Promise<Readonly<ExchangeSnapshotView>>;
  snapshot?(): Readonly<ExchangeSnapshotView>;
}): MarginClientWithMarketsProperty => {
  const currentSnapshot = async (): Promise<Readonly<ExchangeSnapshotView>> => {
    const initial = await exchange.ready();
    return exchange.snapshot ? exchange.snapshot() : initial;
  };
  return {
    markets: {
      async getMarkets() {
        const snapshot = await currentSnapshot();
        return {
          slot: Number(snapshot.slot),
          markets: snapshot.markets.map(marketSummaryFromExchangeMarket),
        };
      },
      getMarket() {
        return Promise.reject(
          new Error(
            "createExchangeMarginClient has no market prices; pass a priceSource"
          )
        );
      },
    },
    collateral: {
      async getAssets() {
        const snapshot = await currentSnapshot();
        return {
          slot: snapshot.slot,
          assets: [...(snapshot.spotCollaterals ?? [])],
        };
      },
    },
  };
};

/**
 * Mark and oracle (index) prices for every market from one
 * `GET /v1/markets/stats/latest` call, e.g. `client.api.markets()`.
 */
export const latestMarketStatsPriceSource = (markets: {
  getLatestMarketsStats(): Promise<LatestMarketsStatsResponse>;
}): MarketPriceSource => {
  const getPrices = async () => {
    const { markets: stats } = await markets.getLatestMarketsStats();
    return {
      markPricesBySymbol: Object.fromEntries(
        stats.map((row) => [row.symbol, row.mark_price])
      ),
      indexPricesBySymbol: Object.fromEntries(
        stats.map((row) => [row.symbol, row.oracle_price])
      ),
    };
  };
  return {
    getPrices,
    getMarkPrices: async () => (await getPrices()).markPricesBySymbol,
    getIndexPrices: async () => (await getPrices()).indexPricesBySymbol,
  };
};
