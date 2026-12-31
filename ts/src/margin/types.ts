import type { TraderStateLockedDeposit } from "@/api/traders/traderState";
export interface LeverageTierParams {
  upperBoundSize: string;
  maxLeverage: string;
  limitOrderRiskFactorBps: string;
}

export interface RiskFactorParams {
  maintenanceMarginFactorBps: string;
  backstopMarginFactorBps: string;
  highRiskMarginFactorBps: string;
}

export interface SnapshotPrice {
  price: number;
  slot: number;
}

export interface SnapshotL2Orderbook {
  bids: Array<[number, number]>;
  asks: Array<[number, number]>;
  mid: number | null;
}

export interface MarketParams {
  symbol: string;
  assetId: number;
  spotPrice?: SnapshotPrice;
  markPriceTicks: string;
  /** Median-of-oracles index price, when supplied. */
  indexPriceTicks?: string;
  l2Orderbook?: SnapshotL2Orderbook;
  tickSize: string;
  baseLotDecimals: number;
  leverageTiers: LeverageTierParams[];
  riskFactors: RiskFactorParams;
  cancelOrderRiskFactorBps: string;
  upnlRiskFactor: string;
  upnlRiskFactorForWithdrawals: string;
  isolatedOnly: boolean;
}

export interface MarginPositionState {
  basePositionLots: string;
  virtualQuotePositionLots: string;
  entryPriceTicks: string;
  /**
   * Funding with the margin-engine sign convention: positive increases
   * effective collateral.
   */
  unsettledFundingQuoteLots: string;
  accumulatedFundingQuoteLots: string;
}

export interface LimitOrderMarginState {
  numAskOrders: number;
  numBidOrders: number;
  lowestAsk: string;
  highestBid: string;
  totalNonReduceOnlyAskBaseLots: string;
  totalReduceOnlyAskBaseLots: string;
  totalNonReduceOnlyBidBaseLots: string;
  totalReduceOnlyBidBaseLots: string;
}

export interface LimitOrderMarginInput {
  /**
   * The order's book sequence number. An order that is not on the book yet,
   * such as a draft, may use any non-numeric id; it is ranked as the newest
   * order at its price.
   */
  orderSequenceNumber: string;
  side: "bid" | "ask";
  priceTicks: string;
  sizeRemainingLots: string;
  initialSizeLots: string;
  reduceOnly: boolean;
  isStopLoss?: boolean;
  isStopLossDirection?: boolean;
  /**
   * Optional status hint. When provided, non-active rows are ignored by the
   * snapshot helpers.
   */
  status?: string;
}

export interface MarketMarginInputs {
  symbol: string;
  position?: MarginPositionState;
  limitOrderMargin?: LimitOrderMarginState;
  limitOrders?: LimitOrderMarginInput[];
}

/**
 * Per-symbol product/order leverage preferences. The margin calculator floors
 * finite values to a millionth of leverage and ignores non-finite values,
 * unsafe values, or values below 1.
 */
export type OrderLeverageLimitsBySymbol = Record<string, number>;

export interface MarginCalculationOptions {
  /** Market whose complete resting order list is supplied for trading admission.
   * Other markets and withdrawal requirements use conservative aggregates. */
  tradingMarketSymbol?: string;
  orderLeverageLimitsBySymbol?: OrderLeverageLimitsBySymbol;
  /** Optional exchange defaults used only for raw spot-balance inputs. */
  spotCollateralParams?: SpotCollateralParams[];
}

/**
 * A spot asset's own oracle price, quoted per synthetic base lot: one base lot
 * (`10^(decimals - baseLotDecimals)` native units) is worth `ticks * tickSize`
 * quote lots.
 */
export interface SpotOraclePriceParams {
  ticks: bigint;
  tickSize: bigint;
  baseLotDecimals: number;
}

/**
 * Exchange configuration for one spot collateral asset. Exactly one of
 * `perpSymbol` and `oraclePrice` is set.
 */
export interface SpotCollateralParams {
  assetIndex: number;
  symbol: string;
  /** Perp market whose index price values the asset. */
  perpSymbol?: string;
  /** The asset's own oracle price, for an asset not bound to a perp market. */
  oraclePrice?: SpotOraclePriceParams;
  decimals: number;
  maxPerTraderBalance: bigint;
  maxGlobalBalance: bigint;
  currGlobalBalance: bigint;
  minMarginDiscountBps: number;
  maxMarginDiscountBps: number;
}

/**
 * One spot collateral asset with the context needed to value it the way the
 * on-chain RiskView does: balance at the pricing perp market's index price, or
 * at the asset's own oracle price, discounted along the linear margin-discount
 * curve. The curve parameters come from `/v1/collateral/assets`.
 */
export interface SpotCollateralMarginInput {
  assetIndex: number;
  /** Spot asset symbol ("SOL"), not necessarily a perp market symbol. */
  symbol: string;
  /** Balance in the asset's native units (lamports for SOL). */
  balance: string;
  /** Native-unit decimals of the asset (9 for SOL). */
  decimals: number;
  /**
   * Perp market whose price values the asset. Defaults to `symbol`. Ignored
   * when `oraclePrice` is set.
   */
  pricingMarketSymbol?: string;
  /**
   * The asset's own oracle price, for an asset not bound to a perp market.
   * When set, no pricing market is consulted.
   */
  oraclePrice?: {
    ticks: string;
    tickSize: string;
    baseLotDecimals: number;
  };
  /**
   * Valuation price in ticks of the pricing market. Defaults to the pricing
   * market's index price. A nonzero balance without an index price fails valuation.
   */
  indexPriceTicks?: string;
  /** Global balance cap in native units — the discount curve's right endpoint. */
  maxGlobalBalance: string;
  /** Margin discount at zero balance, basis points. */
  minMarginDiscountBps: number;
  /** Margin discount at the global cap, basis points. */
  maxMarginDiscountBps: number;
}

export interface SubaccountMarginInputs {
  subaccountIndex: number;
  collateralBalanceQuoteLots: string;
  lockedDeposit?: TraderStateLockedDeposit;
  markets: MarketMarginInputs[];
  spotCollaterals?: SpotCollateralMarginInput[];
  /**
   * Compatibility input for callers that keep balances separate from exchange
   * metadata. The master `spotCollaterals` input remains authoritative when
   * both forms are supplied.
   */
  spotCollateralBalances?: Record<string, string>;
  /** Native-SOL shorthand for `spotCollateralBalances[0xFFFF0000]`. */
  nativeSolCollateralLamports?: string;
}

export interface TraderMarginInputs {
  authority: string;
  traderPdaIndex: number;
  subaccounts: SubaccountMarginInputs[];
}

export type MarginRiskState =
  "healthy" | "unhealthy" | "underwater" | "zeroCollateralNoPositions";

export type MarginRiskTier =
  | "safe"
  | "atRisk"
  | "cancellable"
  | "liquidatable"
  | "backstopLiquidatable"
  | "highRisk";

export interface MarginTotals {
  collateralBalanceQuoteLots: string;
  effectiveCollateralQuoteLots: string;
  effectiveCollateralForWithdrawalsQuoteLots: string;
  /** Maximum quote collateral transferable from cross margin to an isolated
   * subaccount in the same trader PDA. Applies margin and payout bounds but
   * ignores the locked-deposit reserve. Use withdrawableQuoteCollateralQuoteLots
   * for withdrawals or transfers outside this scope. Swaps must preserve the
   * locked reserve in withdrawal capacity after both collateral legs. */
  withdrawableQuoteCollateralPreLockQuoteLots?: string;
  /**
   * Maximum quote collateral withdrawable, mirroring the on-chain
   * get_max_quote_withdrawable_amount: the tighter of
   * effectiveCollateralForWithdrawals + spotCollateralDiscounted - fillLoss -
   * initialMarginForWithdrawals (spot backs the margin) and the positive part
   * of effectiveCollateralForWithdrawals (spot is never paid out as quote),
   * minus the locked deposit remaining once unsettled funding settles (each
   * market's funding loss consumes the lock, as the withdrawal settles funding
   * first), saturating at zero.
   */
  withdrawableQuoteCollateralQuoteLots: string;
  portfolioValueQuoteLots: string;
  initialMarginQuoteLots: string;
  /**
   * Initial margin computed with optional order leverage limits.
   * Present only when it differs from protocol initial margin.
   */
  orderLeverageAdjustedInitialMarginQuoteLots?: string;
  initialMarginForWithdrawalsQuoteLots: string;
  maintenanceMarginQuoteLots: string;
  cancelMarginQuoteLots: string;
  backstopMarginQuoteLots: string;
  highRiskMarginQuoteLots: string;
  limitOrderMarginQuoteLots: string;
  /** Loss if resting orders fill at limit prices worse than mark. Effective
   * collateral is net of it. */
  fillLossQuoteLots: string;
  unrealizedPnlQuoteLots: string;
  discountedUnrealizedPnlQuoteLots: string;
  discountedPnlForWithdrawalsQuoteLots: string;
  unsettledFundingQuoteLots: string;
  accumulatedFundingQuoteLots: string;
  /**
   * Undiscounted spot collateral notional included in portfolioValue.
   * Present only when the inputs carry spot collaterals.
   */
  spotCollateralNotionalQuoteLots?: string;
  /**
   * Discounted spot collateral value included in effectiveCollateral. It stays
   * out of effectiveCollateralForWithdrawals (the quote payout cap) but backs
   * the margin bound of withdrawableQuoteCollateralQuoteLots. Present only
   * when the inputs carry spot collaterals.
   */
  spotCollateralDiscountedQuoteLots?: string;
  riskState: MarginRiskState;
  riskTier: MarginRiskTier;
}

export interface MarketMarginResult {
  symbol: string;
  basePositionLots: string;
  virtualQuotePositionLots: string;
  entryPriceTicks: string;
  unrealizedPnlQuoteLots: string;
  discountedUnrealizedPnlQuoteLots: string;
  positionInitialMarginQuoteLots: string;
  initialMarginQuoteLots: string;
  maintenanceMarginQuoteLots: string;
  cancelMarginQuoteLots: string;
  backstopMarginQuoteLots: string;
  highRiskMarginQuoteLots: string;
  limitOrderMarginQuoteLots: string;
  /** Loss if this market's resting orders fill at limit prices worse than
   * mark. Effective collateral is net of it. */
  fillLossQuoteLots: string;
  positionValueQuoteLots: string;
  unsettledFundingQuoteLots: string;
  accumulatedFundingQuoteLots: string;
}

export interface OrderMarginResult {
  symbol: string;
  orderSequenceNumber: string;
  side: "bid" | "ask";
  priceTicks: string;
  tradeSizeRemainingLots: string;
  initialSizeLots: string;
  reduceOnly: boolean;
  isStopLoss: boolean;
  isStopLossDirection: boolean;
  /**
   * Standalone exposure estimate; excludes other orders. Not additive.
   */
  marginRequirementQuoteLots: string;
  /**
   * Margin requirement computed with optional order leverage limits.
   * Present only when it differs from protocol margin requirement.
   */
  orderLeverageAdjustedMarginRequirementQuoteLots?: string;
  marginFactorBps: string;
}

/** One spot collateral asset valued for margin. */
export interface SpotCollateralMarginResult {
  assetIndex: number;
  symbol: string;
  /** Perp market whose price values this collateral; absent for an asset
   * priced by its own oracle, whose value does not move with any market. */
  pricingMarketSymbol?: string;
  /** Balance in the asset's native units. */
  balance: string;
  /** Native units represented by one base lot of the pricing market. */
  nativeUnitsPerBaseLot: string;
  /** Share of notional retained after the margin haircut. */
  retainedBps: string;
  /** Balance valued at the pricing market's price (undiscounted). */
  notionalQuoteLots: string;
  /** Notional with the margin discount applied. */
  discountedQuoteLots: string;
}

export interface SubaccountMarginResult {
  subaccountIndex: number;
  margin: MarginTotals;
  marketMargins: MarketMarginResult[];
  limitOrders: OrderMarginResult[];
  /** Present only when the inputs carry spot collaterals. */
  spotCollaterals?: SpotCollateralMarginResult[];
}

export interface TraderMarginResult {
  authority: string;
  traderPdaIndex: number;
  subaccounts: SubaccountMarginResult[];
}

export interface MarginSnapshotSource {
  type: "s3" | "file" | "rpc";
  bucket?: string;
  prefix?: string;
  slot?: number;
  path?: string;
  url?: string;
}

export interface TraderExpectedSnapshot {
  subaccounts: Array<{
    traderKey: string;
    traderSubaccountIndex: number;
    margin: MarginTotals;
    marketMargins: MarketMarginResult[];
    limitOrders: OrderMarginResult[];
  }>;
}

export interface MarginSnapshotTrader {
  authority: string;
  traderPdaIndex: number;
  message: unknown;
  expected: TraderExpectedSnapshot;
}

export interface MarginSnapshotFile {
  schemaVersion: number;
  generatedAt: string;
  slot: number;
  snapshotSource: MarginSnapshotSource;
  markets: MarketParams[];
  traders: MarginSnapshotTrader[];
}
