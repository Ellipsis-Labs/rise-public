import type { HttpTransport } from "@/http/transport";
import { get, post } from "@/http/transport";
import type { ParamValue, RequestSignalOptions } from "@/http/transport";
import { withRequestSignal } from "@/api/utils/requestOptions";
import type { InstructionsWithAccountsAndData } from "@/primitives/_utilityTypes";
import { AccountRole, address } from "@solana/kit";
import type { Authority, TraderAddress } from "@/primitives";
import type { PhoenixFlightClientConfig } from "@/flight/client";
import { resolvePhoenixFlightFeeCollectorTraderAddress } from "@/flight/client";
import type {
  ApiInstructionResponse,
  CancelConditionalOrderRequest,
  CancelStopLossOrderRequest,
  OrderHistoryRequest,
  OrderHistoryResponse,
  OrderHistoryV2Request,
  OrderHistoryV2Response,
  OrganizedOrderHistoryV2Response,
  TwapChildOrdersRequest,
  TwapChildOrdersResponse,
  PlaceIsolatedOrderEnhancedInstructionsResponse,
  PlaceIsolatedLimitOrderRequest,
  PlaceIsolatedLimitOrderWithConditionalsRequest,
  PlaceIsolatedMarketOrderRequest,
  PlaceAttachedConditionalOrderRequest,
  PlacePositionConditionalOrderRequest,
  PlaceStopLossOrderRequest,
} from "./types";
import {
  ApiInstructionResponseSchema,
  CancelConditionalOrderRequestSchema,
  CancelStopLossOrderRequestSchema,
  OrderHistoryResponseSchema,
  OrderHistoryV2ResponseSchema,
  OrganizedOrderHistoryV2ResponseSchema,
  TwapChildOrdersResponseSchema,
  PlaceIsolatedOrderEnhancedResponseSchema,
  PlaceIsolatedLimitOrderRequestSchema,
  PlaceIsolatedLimitOrderWithConditionalsRequestSchema,
  PlaceIsolatedMarketOrderRequestSchema,
  PlaceAttachedConditionalOrderRequestSchema,
  PlacePositionConditionalOrderRequestSchema,
  PlaceStopLossOrderRequestSchema,
} from "./types";

const buildOrderHistoryQuery = (
  request?: OrderHistoryRequest
): Record<string, ParamValue> | undefined => {
  if (!request) return undefined;

  const params: Record<string, ParamValue> = {};

  if (request.traderPdaIndex !== undefined)
    params.traderPdaIndex = request.traderPdaIndex;
  if (request.marketSymbol) params.marketSymbol = request.marketSymbol;
  if (request.limit !== undefined) params.limit = request.limit;
  if (request.cursor) params.cursor = request.cursor;
  if (request.privyId) params.privyId = request.privyId;
  if (request.orderStatus) params.orderStatus = request.orderStatus;

  return Object.keys(params).length > 0 ? params : undefined;
};

const buildOrderHistoryV2Query = (
  request?: OrderHistoryV2Request<boolean>
): Record<string, ParamValue> | undefined => {
  if (!request) {
    return undefined;
  }

  const params: Record<string, ParamValue> = {};

  if (request.marketSymbol) params.market_symbol = request.marketSymbol;
  if (request.limit !== undefined) params.limit = request.limit;
  if (request.cursor) params.cursor = request.cursor;
  if (request.startTime) params.start_time = request.startTime.toISOString();
  if (request.endTime) params.end_time = request.endTime.toISOString();
  if (request.organizeTwapOrders !== undefined) {
    params.organize_twap_orders = request.organizeTwapOrders;
  }

  return Object.keys(params).length > 0 ? params : undefined;
};

const toInstruction = (
  apiInstruction: ApiInstructionResponse
): InstructionsWithAccountsAndData => ({
  programAddress: address(apiInstruction.programId),
  accounts: apiInstruction.keys.map((account) => ({
    address: address(account.pubkey),
    role: account.isSigner
      ? account.isWritable
        ? AccountRole.WRITABLE_SIGNER
        : AccountRole.READONLY_SIGNER
      : account.isWritable
        ? AccountRole.WRITABLE
        : AccountRole.READONLY,
  })),
  data: Uint8Array.from(apiInstruction.data),
});

interface V1OrdersClientConfig {
  defaultFlight?: {
    config: PhoenixFlightClientConfig;
    resolveFeeCollectorTraderAddress: (
      builderAuthority?: Authority
    ) => Promise<TraderAddress>;
  };
}

const resolveDefaultFlightFeeCollectorTrader = async (
  defaultFlight: NonNullable<V1OrdersClientConfig["defaultFlight"]>,
  requestFlightBuilderAuthority?: Authority
): Promise<TraderAddress> => {
  if (
    requestFlightBuilderAuthority !== undefined &&
    requestFlightBuilderAuthority !== defaultFlight.config.builderAuthority
  ) {
    // When the request overrides the builder, derive the collector for that
    // builder instead of reusing the configured default pair.
    return defaultFlight.resolveFeeCollectorTraderAddress(
      requestFlightBuilderAuthority
    );
  }

  return resolvePhoenixFlightFeeCollectorTraderAddress(
    defaultFlight.config,
    () => defaultFlight.resolveFeeCollectorTraderAddress()
  );
};

interface FlightOrderRoutingRequest {
  flightBuilderAuthority?: string | null;
  flightFeeCollectorTrader?: string | null;
}

const withDefaultFlightOrderRouting = async <
  T extends FlightOrderRoutingRequest,
>(
  request: T,
  defaultFlight: V1OrdersClientConfig["defaultFlight"]
): Promise<T> => {
  if (!defaultFlight) {
    return request;
  }

  const flightBuilderAuthority =
    request.flightBuilderAuthority ?? defaultFlight.config.builderAuthority;
  const requestFlightBuilderAuthority =
    request.flightBuilderAuthority ?? undefined;
  const flightFeeCollectorTrader =
    request.flightFeeCollectorTrader ??
    (await resolveDefaultFlightFeeCollectorTrader(
      defaultFlight,
      requestFlightBuilderAuthority as Authority | undefined
    ));

  return {
    ...request,
    flightBuilderAuthority,
    flightFeeCollectorTrader,
  };
};

export class V1OrdersClient {
  constructor(
    private readonly http: HttpTransport,
    private readonly config: V1OrdersClientConfig = {}
  ) {}

  async getTraderOrderHistory(
    authority: string,
    request?: OrderHistoryRequest,
    options?: RequestSignalOptions
  ): Promise<OrderHistoryResponse> {
    return get(
      this.http,
      `/v1/trader/${encodeURIComponent(authority)}/order-history`,
      OrderHistoryResponseSchema,
      withRequestSignal({ params: buildOrderHistoryQuery(request) }, options)
    );
  }

  getTraderOrderHistoryV2(
    traderPubkey: string,
    request: OrderHistoryV2Request<true> & { organizeTwapOrders: true },
    options?: RequestSignalOptions
  ): Promise<OrganizedOrderHistoryV2Response>;
  getTraderOrderHistoryV2(
    traderPubkey: string,
    request?: OrderHistoryV2Request,
    options?: RequestSignalOptions
  ): Promise<OrderHistoryV2Response>;
  getTraderOrderHistoryV2(
    traderPubkey: string,
    request?: OrderHistoryV2Request<boolean>,
    options?: RequestSignalOptions
  ): Promise<OrderHistoryV2Response | OrganizedOrderHistoryV2Response>;
  async getTraderOrderHistoryV2(
    traderPubkey: string,
    request?: OrderHistoryV2Request<boolean>,
    options?: RequestSignalOptions
  ): Promise<OrderHistoryV2Response | OrganizedOrderHistoryV2Response> {
    const endpoint = `/v1/traders/${encodeURIComponent(traderPubkey)}/orders_v2`;
    const requestOptions = withRequestSignal(
      { params: buildOrderHistoryV2Query(request) },
      options
    );
    if (request?.organizeTwapOrders === true) {
      return get(
        this.http,
        endpoint,
        OrganizedOrderHistoryV2ResponseSchema,
        requestOptions
      );
    }
    return get(
      this.http,
      endpoint,
      OrderHistoryV2ResponseSchema,
      requestOptions
    );
  }

  /** One page of a TWAP's child orders, in execution order, by the `parentOrderId` of its organized history entry. */
  async getTwapChildOrders(
    parentOrderId: string,
    request: TwapChildOrdersRequest,
    options?: RequestSignalOptions
  ): Promise<TwapChildOrdersResponse> {
    const params: Record<string, ParamValue> = { limit: request.limit };
    if (request.cursor) params.cursor = request.cursor;
    return get(
      this.http,
      `/v1/twap-orders/${encodeURIComponent(parentOrderId)}/children`,
      TwapChildOrdersResponseSchema,
      withRequestSignal({ params }, options)
    );
  }

  async cancelConditionalOrder(
    request: CancelConditionalOrderRequest,
    options?: RequestSignalOptions
  ): Promise<InstructionsWithAccountsAndData[]> {
    return (
      await post(
        this.http,
        "/v1/ix/cancel-conditional-order",
        ApiInstructionResponseSchema.array(),
        CancelConditionalOrderRequestSchema.parse(request),
        withRequestSignal(undefined, options)
      )
    ).map(toInstruction);
  }

  /** @deprecated Legacy stop-loss endpoint. Use {@link placePositionConditionalOrder}. */
  async placeStopLossOrder(
    request: PlaceStopLossOrderRequest,
    options?: RequestSignalOptions
  ): Promise<InstructionsWithAccountsAndData[]> {
    const routedRequest = await withDefaultFlightOrderRouting(
      request,
      this.config.defaultFlight
    );
    return (
      await post(
        this.http,
        "/v1/ix/place-stop-loss-order",
        ApiInstructionResponseSchema.array(),
        PlaceStopLossOrderRequestSchema.parse(routedRequest),
        withRequestSignal(undefined, options)
      )
    ).map(toInstruction);
  }

  /** @deprecated Legacy stop-loss endpoint. Use {@link cancelConditionalOrder}. */
  async cancelStopLossOrder(
    request: CancelStopLossOrderRequest,
    options?: RequestSignalOptions
  ): Promise<InstructionsWithAccountsAndData[]> {
    return (
      await post(
        this.http,
        "/v1/ix/cancel-stop-loss-order",
        ApiInstructionResponseSchema.array(),
        CancelStopLossOrderRequestSchema.parse(request),
        withRequestSignal(undefined, options)
      )
    ).map(toInstruction);
  }

  async placeAttachedConditionalOrder(
    request: PlaceAttachedConditionalOrderRequest,
    options?: RequestSignalOptions
  ): Promise<InstructionsWithAccountsAndData[]> {
    const routedRequest = await withDefaultFlightOrderRouting(
      request,
      this.config.defaultFlight
    );
    return (
      await post(
        this.http,
        "/v1/ix/place-attached-conditional-order",
        ApiInstructionResponseSchema.array(),
        PlaceAttachedConditionalOrderRequestSchema.parse(routedRequest),
        withRequestSignal(undefined, options)
      )
    ).map(toInstruction);
  }

  async placePositionConditionalOrder(
    request: PlacePositionConditionalOrderRequest,
    options?: RequestSignalOptions
  ): Promise<InstructionsWithAccountsAndData[]> {
    const routedRequest = await withDefaultFlightOrderRouting(
      request,
      this.config.defaultFlight
    );
    return (
      await post(
        this.http,
        "/v1/ix/place-position-conditional-order",
        ApiInstructionResponseSchema.array(),
        PlacePositionConditionalOrderRequestSchema.parse(routedRequest),
        withRequestSignal(undefined, options)
      )
    ).map(toInstruction);
  }

  async placeIsolatedLimitOrder(
    request: PlaceIsolatedLimitOrderRequest,
    options?: RequestSignalOptions
  ): Promise<InstructionsWithAccountsAndData[]> {
    const routedRequest = await withDefaultFlightOrderRouting(
      request,
      this.config.defaultFlight
    );
    return (
      await post(
        this.http,
        "/v1/ix/place-isolated-limit-order",
        ApiInstructionResponseSchema.array(),
        PlaceIsolatedLimitOrderRequestSchema.parse(routedRequest),
        withRequestSignal(undefined, options)
      )
    ).map(toInstruction);
  }

  async placeIsolatedLimitOrderWithConditionals(
    request: PlaceIsolatedLimitOrderWithConditionalsRequest,
    options?: RequestSignalOptions
  ): Promise<InstructionsWithAccountsAndData[]> {
    const routedRequest = await withDefaultFlightOrderRouting(
      request,
      this.config.defaultFlight
    );
    return (
      await post(
        this.http,
        "/v1/ix/place-isolated-limit-order-with-conditionals",
        ApiInstructionResponseSchema.array(),
        PlaceIsolatedLimitOrderWithConditionalsRequestSchema.parse(
          routedRequest
        ),
        withRequestSignal(undefined, options)
      )
    ).map(toInstruction);
  }

  async placeIsolatedLimitOrderEnhanced(
    request: PlaceIsolatedLimitOrderRequest,
    options?: RequestSignalOptions
  ): Promise<PlaceIsolatedOrderEnhancedInstructionsResponse> {
    const routedRequest = await withDefaultFlightOrderRouting(
      request,
      this.config.defaultFlight
    );
    const response = await post(
      this.http,
      "/v1/ix/place-isolated-limit-order-enhanced",
      PlaceIsolatedOrderEnhancedResponseSchema,
      PlaceIsolatedLimitOrderRequestSchema.parse(routedRequest),
      withRequestSignal(undefined, options)
    );

    return {
      instructions: response.instructions.map(toInstruction),
      estimatedLiquidationPriceUsd: response.estimatedLiquidationPriceUsd,
    };
  }

  async placeIsolatedMarketOrder(
    request: PlaceIsolatedMarketOrderRequest,
    options?: RequestSignalOptions
  ): Promise<InstructionsWithAccountsAndData[]> {
    const routedRequest = await withDefaultFlightOrderRouting(
      request,
      this.config.defaultFlight
    );
    return (
      await post(
        this.http,
        "/v1/ix/place-isolated-market-order",
        ApiInstructionResponseSchema.array(),
        PlaceIsolatedMarketOrderRequestSchema.parse(routedRequest),
        withRequestSignal(undefined, options)
      )
    ).map(toInstruction);
  }

  async placeIsolatedMarketOrderEnhanced(
    request: PlaceIsolatedMarketOrderRequest,
    options?: RequestSignalOptions
  ): Promise<PlaceIsolatedOrderEnhancedInstructionsResponse> {
    const routedRequest = await withDefaultFlightOrderRouting(
      request,
      this.config.defaultFlight
    );
    const response = await post(
      this.http,
      "/v1/ix/place-isolated-market-order-enhanced",
      PlaceIsolatedOrderEnhancedResponseSchema,
      PlaceIsolatedMarketOrderRequestSchema.parse(routedRequest),
      withRequestSignal(undefined, options)
    );

    return {
      instructions: response.instructions.map(toInstruction),
      estimatedLiquidationPriceUsd: response.estimatedLiquidationPriceUsd,
    };
  }
}
