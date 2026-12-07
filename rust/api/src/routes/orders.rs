use phoenix_rise_ix::types::{IsolatedCollateralFlow, Side};
use phoenix_rise_types::order_history_v2::{
    OrderHistoryV2QueryParams, OrderHistoryV2Response, OrganizedOrderHistoryV2Response,
    TwapChildOrdersQueryParams, TwapChildOrdersResponse,
};
use phoenix_rise_types::prelude::{
    ApiInstructionResponse, CancelConditionalOrderRequest, CancelStopLossOrderRequest,
    OrderHistoryQueryParams, OrderHistoryResponse, PlaceAttachedConditionalOrderRequest,
    PlaceIsolatedLimitOrderEnhancedResponse, PlaceIsolatedLimitOrderRequest,
    PlaceIsolatedLimitOrderWithConditionalsRequest, PlaceIsolatedMarketOrderEnhancedResponse,
    PlaceIsolatedMarketOrderRequest, PlaceIsolatedMarketOrderV2Request,
    PlacePositionConditionalOrderRequest, PlaceStopLossOrderRequest, TpSlOrderConfig,
};
use serde::de::DeserializeOwned;
use solana_instruction::{AccountMeta, Instruction};
use solana_pubkey::Pubkey;

use crate::http_client::HttpClientInner;
use crate::http_error::PhoenixHttpError;
use crate::trader_key::TraderKey;

pub struct OrdersClient<'a> {
    pub(crate) http: &'a HttpClientInner,
}

#[derive(serde::Serialize)]
struct OrderHistoryV2Query<'a> {
    #[serde(flatten)]
    params: &'a OrderHistoryV2QueryParams,
    organize_twap_orders: bool,
}

impl OrdersClient<'_> {
    pub async fn get_trader_order_history(
        &self,
        authority: &Pubkey,
        params: OrderHistoryQueryParams,
    ) -> Result<OrderHistoryResponse, PhoenixHttpError> {
        self.get_order_history_internal(authority, params).await
    }

    pub async fn get_trader_order_history_with_trader_key(
        &self,
        trader_key: &TraderKey,
        params: OrderHistoryQueryParams,
    ) -> Result<OrderHistoryResponse, PhoenixHttpError> {
        let params = params.with_pda_index(trader_key.pda_index);
        self.get_order_history_internal(&trader_key.authority(), params)
            .await
    }

    async fn get_order_history_internal(
        &self,
        authority: &Pubkey,
        params: OrderHistoryQueryParams,
    ) -> Result<OrderHistoryResponse, PhoenixHttpError> {
        self.http
            .get_json_with_query(&format!("/v1/trader/{}/order-history", authority), &params)
            .await
    }

    /// Fetch flat V2 history for a wallet authority, including TWAP children.
    pub async fn get_user_order_history_v2(
        &self,
        authority: &Pubkey,
        params: OrderHistoryV2QueryParams,
    ) -> Result<OrderHistoryV2Response, PhoenixHttpError> {
        self.get_order_history_v2_internal(
            &format!("/v1/users/{authority}/orders_v2"),
            params,
            false,
        )
        .await
    }

    /// Fetch flat V2 history for an actual trader PDA, not its wallet
    /// authority.
    pub async fn get_trader_order_history_v2(
        &self,
        trader_pda: &Pubkey,
        params: OrderHistoryV2QueryParams,
    ) -> Result<OrderHistoryV2Response, PhoenixHttpError> {
        let params = OrderHistoryV2QueryParams {
            trader_pda_index: None,
            ..params
        };
        self.get_order_history_v2_internal(
            &format!("/v1/traders/{trader_pda}/orders_v2"),
            params,
            false,
        )
        .await
    }

    /// Fetch terminal TWAP parents and standalone orders for a wallet
    /// authority. Start without a cursor when switching between flat and
    /// organized history.
    pub async fn get_user_organized_order_history_v2(
        &self,
        authority: &Pubkey,
        params: OrderHistoryV2QueryParams,
    ) -> Result<OrganizedOrderHistoryV2Response, PhoenixHttpError> {
        self.get_order_history_v2_internal(
            &format!("/v1/users/{authority}/orders_v2"),
            params,
            true,
        )
        .await
    }

    /// Fetch terminal TWAP parents and standalone orders for an actual trader
    /// PDA. Start without a cursor when switching between flat and
    /// organized history.
    pub async fn get_trader_organized_order_history_v2(
        &self,
        trader_pda: &Pubkey,
        params: OrderHistoryV2QueryParams,
    ) -> Result<OrganizedOrderHistoryV2Response, PhoenixHttpError> {
        let params = OrderHistoryV2QueryParams {
            trader_pda_index: None,
            ..params
        };
        self.get_order_history_v2_internal(
            &format!("/v1/traders/{trader_pda}/orders_v2"),
            params,
            true,
        )
        .await
    }

    /// Fetch one page of a TWAP's child orders, in execution order, by the
    /// `parentOrderId` of its organized history entry.
    pub async fn get_twap_child_orders(
        &self,
        parent_order_id: &str,
        params: TwapChildOrdersQueryParams,
    ) -> Result<TwapChildOrdersResponse, PhoenixHttpError> {
        self.http
            .get_json_with_query(
                &format!("/v1/twap-orders/{parent_order_id}/children"),
                &params,
            )
            .await
    }

    async fn get_order_history_v2_internal<T: DeserializeOwned>(
        &self,
        path: &str,
        params: OrderHistoryV2QueryParams,
        organize_twap_orders: bool,
    ) -> Result<T, PhoenixHttpError> {
        self.http
            .get_json_with_query(
                path,
                &OrderHistoryV2Query {
                    params: &params,
                    organize_twap_orders,
                },
            )
            .await
    }

    pub async fn build_isolated_limit_order_tx(
        &self,
        authority: &Pubkey,
        symbol: &str,
        side: Side,
        price: f64,
        num_base_lots: u64,
        collateral: Option<IsolatedCollateralFlow>,
        allow_cross_and_isolated: bool,
    ) -> Result<Vec<Instruction>, PhoenixHttpError> {
        let transfer_amount = collateral_transfer_amount(&collateral)?;

        let request = PlaceIsolatedLimitOrderRequest {
            authority: authority.to_string(),
            symbol: symbol.to_string(),
            side: side.to_api_string().to_string(),
            price: Some(price),
            num_base_lots: Some(num_base_lots),
            transfer_amount,
            allow_cross_and_isolated_for_asset: Some(allow_cross_and_isolated),
            ..Default::default()
        };

        self.build_isolated_limit_order_tx_with_request(request)
            .await
    }

    pub async fn build_isolated_limit_order_tx_with_request(
        &self,
        request: PlaceIsolatedLimitOrderRequest,
    ) -> Result<Vec<Instruction>, PhoenixHttpError> {
        let api_ixs: Vec<ApiInstructionResponse> = self
            .http
            .post_json("/v1/ix/place-isolated-limit-order", &request)
            .await?;

        api_ixs.into_iter().map(try_into_instruction).collect()
    }

    pub async fn cancel_conditional_order(
        &self,
        request: CancelConditionalOrderRequest,
    ) -> Result<Vec<Instruction>, PhoenixHttpError> {
        self.post_instruction_request("/v1/ix/cancel-conditional-order", &request)
            .await
    }

    #[deprecated(
        since = "0.6.4",
        note = "legacy stop-loss endpoint; use place_position_conditional_order"
    )]
    pub async fn place_stop_loss_order(
        &self,
        request: PlaceStopLossOrderRequest,
    ) -> Result<Vec<Instruction>, PhoenixHttpError> {
        self.post_instruction_request("/v1/ix/place-stop-loss-order", &request)
            .await
    }

    #[deprecated(
        since = "0.6.4",
        note = "legacy stop-loss endpoint; use cancel_conditional_order"
    )]
    pub async fn cancel_stop_loss_order(
        &self,
        request: CancelStopLossOrderRequest,
    ) -> Result<Vec<Instruction>, PhoenixHttpError> {
        self.post_instruction_request("/v1/ix/cancel-stop-loss-order", &request)
            .await
    }

    pub async fn place_attached_conditional_order(
        &self,
        request: PlaceAttachedConditionalOrderRequest,
    ) -> Result<Vec<Instruction>, PhoenixHttpError> {
        self.post_instruction_request("/v1/ix/place-attached-conditional-order", &request)
            .await
    }

    pub async fn place_position_conditional_order(
        &self,
        request: PlacePositionConditionalOrderRequest,
    ) -> Result<Vec<Instruction>, PhoenixHttpError> {
        self.post_instruction_request("/v1/ix/place-position-conditional-order", &request)
            .await
    }

    pub async fn build_isolated_limit_order_tx_enhanced(
        &self,
        authority: &Pubkey,
        symbol: &str,
        side: Side,
        price: f64,
        num_base_lots: u64,
        collateral: Option<IsolatedCollateralFlow>,
        allow_cross_and_isolated: bool,
    ) -> Result<(Vec<Instruction>, Option<f64>), PhoenixHttpError> {
        let transfer_amount = collateral_transfer_amount(&collateral)?;

        let request = PlaceIsolatedLimitOrderRequest {
            authority: authority.to_string(),
            symbol: symbol.to_string(),
            side: side.to_api_string().to_string(),
            price: Some(price),
            num_base_lots: Some(num_base_lots),
            transfer_amount,
            allow_cross_and_isolated_for_asset: Some(allow_cross_and_isolated),
            ..Default::default()
        };

        self.build_isolated_limit_order_tx_enhanced_with_request(request)
            .await
    }

    pub async fn place_isolated_limit_order_with_conditionals(
        &self,
        request: PlaceIsolatedLimitOrderWithConditionalsRequest,
    ) -> Result<Vec<Instruction>, PhoenixHttpError> {
        self.post_instruction_request(
            "/v1/ix/place-isolated-limit-order-with-conditionals",
            &request,
        )
        .await
    }

    pub async fn build_isolated_limit_order_tx_enhanced_with_request(
        &self,
        request: PlaceIsolatedLimitOrderRequest,
    ) -> Result<(Vec<Instruction>, Option<f64>), PhoenixHttpError> {
        let enhanced: PlaceIsolatedLimitOrderEnhancedResponse = self
            .http
            .post_json("/v1/ix/place-isolated-limit-order-enhanced", &request)
            .await?;

        let instructions = enhanced
            .instructions
            .into_iter()
            .map(try_into_instruction)
            .collect::<Result<Vec<_>, _>>()?;

        Ok((instructions, enhanced.estimated_liquidation_price_usd))
    }

    pub async fn build_isolated_market_order_tx(
        &self,
        authority: &Pubkey,
        symbol: &str,
        side: Side,
        num_base_lots: u64,
        collateral: Option<IsolatedCollateralFlow>,
        allow_cross_and_isolated: bool,
        tp_sl: Option<TpSlOrderConfig>,
    ) -> Result<Vec<Instruction>, PhoenixHttpError> {
        let transfer_amount = collateral_transfer_amount(&collateral)?;

        let request = PlaceIsolatedMarketOrderRequest {
            authority: authority.to_string(),
            symbol: symbol.to_string(),
            side: side.to_api_string().to_string(),
            num_base_lots: Some(num_base_lots),
            transfer_amount,
            allow_cross_and_isolated_for_asset: Some(allow_cross_and_isolated),
            tp_sl,
            ..Default::default()
        };

        self.build_isolated_market_order_tx_with_request(request)
            .await
    }

    pub async fn build_isolated_market_order_tx_with_request(
        &self,
        request: PlaceIsolatedMarketOrderRequest,
    ) -> Result<Vec<Instruction>, PhoenixHttpError> {
        let api_ixs: Vec<ApiInstructionResponse> = self
            .http
            .post_json("/v1/ix/place-isolated-market-order", &request)
            .await?;

        api_ixs.into_iter().map(try_into_instruction).collect()
    }

    pub async fn build_isolated_market_order_tx_v2_with_request(
        &self,
        request: PlaceIsolatedMarketOrderV2Request,
    ) -> Result<Vec<Instruction>, PhoenixHttpError> {
        let api_ixs: Vec<ApiInstructionResponse> = self
            .http
            .post_json("/v1/ix/place-isolated-market-order", &request)
            .await?;

        api_ixs.into_iter().map(try_into_instruction).collect()
    }

    pub async fn build_isolated_market_order_tx_enhanced(
        &self,
        authority: &Pubkey,
        symbol: &str,
        side: Side,
        num_base_lots: u64,
        collateral: Option<IsolatedCollateralFlow>,
        allow_cross_and_isolated: bool,
        tp_sl: Option<TpSlOrderConfig>,
    ) -> Result<(Vec<Instruction>, Option<f64>), PhoenixHttpError> {
        let transfer_amount = collateral_transfer_amount(&collateral)?;

        let request = PlaceIsolatedMarketOrderRequest {
            authority: authority.to_string(),
            symbol: symbol.to_string(),
            side: side.to_api_string().to_string(),
            num_base_lots: Some(num_base_lots),
            transfer_amount,
            allow_cross_and_isolated_for_asset: Some(allow_cross_and_isolated),
            tp_sl,
            ..Default::default()
        };

        self.build_isolated_market_order_tx_enhanced_with_request(request)
            .await
    }

    pub async fn build_isolated_market_order_tx_enhanced_with_request(
        &self,
        request: PlaceIsolatedMarketOrderRequest,
    ) -> Result<(Vec<Instruction>, Option<f64>), PhoenixHttpError> {
        let enhanced: PlaceIsolatedMarketOrderEnhancedResponse = self
            .http
            .post_json("/v1/ix/place-isolated-market-order-enhanced", &request)
            .await?;

        let instructions = enhanced
            .instructions
            .into_iter()
            .map(try_into_instruction)
            .collect::<Result<Vec<_>, _>>()?;

        Ok((instructions, enhanced.estimated_liquidation_price_usd))
    }

    pub async fn build_isolated_market_order_tx_enhanced_v2_with_request(
        &self,
        request: PlaceIsolatedMarketOrderV2Request,
    ) -> Result<(Vec<Instruction>, Option<f64>), PhoenixHttpError> {
        let enhanced: PlaceIsolatedMarketOrderEnhancedResponse = self
            .http
            .post_json("/v1/ix/place-isolated-market-order-enhanced", &request)
            .await?;

        let instructions = enhanced
            .instructions
            .into_iter()
            .map(try_into_instruction)
            .collect::<Result<Vec<_>, _>>()?;

        Ok((instructions, enhanced.estimated_liquidation_price_usd))
    }

    async fn post_instruction_request<B: serde::Serialize>(
        &self,
        path: &str,
        request: &B,
    ) -> Result<Vec<Instruction>, PhoenixHttpError> {
        let api_ixs: Vec<ApiInstructionResponse> = self.http.post_json(path, request).await?;
        api_ixs.into_iter().map(try_into_instruction).collect()
    }
}

fn collateral_transfer_amount(
    collateral: &Option<IsolatedCollateralFlow>,
) -> Result<u64, PhoenixHttpError> {
    match collateral {
        Some(IsolatedCollateralFlow::TransferFromCrossMargin { collateral }) => Ok(*collateral),
        Some(
            IsolatedCollateralFlow::Deposit { .. }
            | IsolatedCollateralFlow::TransferSpotFromCrossMargin { .. }
            | IsolatedCollateralFlow::Combined(_),
        ) => Err(PhoenixHttpError::ApiError {
            status: 0,
            message: "Only IsolatedCollateralFlow::TransferFromCrossMargin is supported by the \
                      server-side endpoint; build other flows locally with PhoenixTxBuilder"
                .to_string(),
            error_code: None,
        }),
        None => Ok(0),
    }
}

fn try_into_instruction(api_ix: ApiInstructionResponse) -> Result<Instruction, PhoenixHttpError> {
    let program_id: Pubkey = api_ix
        .program_id
        .parse()
        .map_err(|e| PhoenixHttpError::ParseFailed(format!("Invalid program_id pubkey: {}", e)))?;

    let accounts = api_ix
        .keys
        .into_iter()
        .map(|meta| {
            let pubkey: Pubkey = meta.pubkey.parse().map_err(|e| {
                PhoenixHttpError::ParseFailed(format!("Invalid account pubkey: {}", e))
            })?;
            Ok(if meta.is_writable {
                AccountMeta::new(pubkey, meta.is_signer)
            } else {
                AccountMeta::new_readonly(pubkey, meta.is_signer)
            })
        })
        .collect::<Result<Vec<_>, PhoenixHttpError>>()?;

    Ok(Instruction::new_with_bytes(
        program_id,
        &api_ix.data,
        accounts,
    ))
}
