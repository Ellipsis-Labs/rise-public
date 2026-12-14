import { PhoenixHttpError } from "@/errors";
import type { HttpTransport, RequestSignalOptions } from "@/http/transport";
import { get, post } from "@/http/transport";
import { withRequestSignal } from "@/api/utils/requestOptions";
import { ExchangeSnapshotViewSchema } from "../exchange";
import {
  buildActivateReferralTxRequest,
  referralActivationExchangeAccountsFromSnapshot,
  type BuildActivateReferralTxRequestResult,
  type BuildActivateReferralTxRequestWithClientParams,
} from "./referralActivationTx";
import type {
  ActivateInviteResponse,
  ActivateReferralRequest,
  ActivateReferralTxRequest,
  ActivateReferralTxResponse,
  CheckWalletResponse,
  ReferralActivationPermissionResponse,
} from "./types";
import {
  ActivateInviteResponseSchema,
  ActivateReferralRequestSchema,
  ActivateReferralTxRequestSchema,
  ActivateReferralTxResponseSchema,
  CheckWalletResponseSchema,
  ReferralActivationPermissionResponseSchema,
} from "./types";

const REFERRAL_ACTIVATION_AUTH_MESSAGE =
  "Referral activation requires an authenticated user session for the authority wallet. " +
  "Create the Rise client with auth enabled and sign in as that wallet owner before calling /v1/referral/activate.";

function withReferralActivationAuthContext(error: unknown): never {
  if (
    error instanceof PhoenixHttpError &&
    (error.status === 401 ||
      error.code === "missing_access_token" ||
      error.code === "invalid_access_token" ||
      error.code === "access_token_expired" ||
      error.code === "session_missing" ||
      error.code === "no_auth_session" ||
      error.code === "user_only")
  ) {
    throw new PhoenixHttpError(
      error.status,
      `${REFERRAL_ACTIVATION_AUTH_MESSAGE}\n${error.message}`,
      error.code,
      error.retryAfterSeconds,
      error.body
    );
  }

  throw error;
}

export class V1InviteClient {
  constructor(private readonly http: HttpTransport) {}

  async checkWallet(
    wallet: string,
    options?: RequestSignalOptions
  ): Promise<CheckWalletResponse> {
    return get(
      this.http,
      `/v1/invite/check/${wallet}`,
      CheckWalletResponseSchema,
      withRequestSignal(undefined, options)
    );
  }

  async activateReferral(
    request: ActivateReferralRequest,
    options?: RequestSignalOptions
  ): Promise<ActivateInviteResponse> {
    const payload = ActivateReferralRequestSchema.parse(request);
    try {
      return await post(
        this.http,
        "/v1/referral/activate",
        ActivateInviteResponseSchema,
        payload,
        withRequestSignal({ auth: "required" }, options)
      );
    } catch (error) {
      withReferralActivationAuthContext(error);
    }
  }

  async getReferralActivationPermission(
    options?: RequestSignalOptions
  ): Promise<ReferralActivationPermissionResponse> {
    return get(
      this.http,
      "/v1/referral/activation-permission",
      ReferralActivationPermissionResponseSchema,
      withRequestSignal(undefined, options)
    );
  }

  async activateReferralTx(
    request: ActivateReferralTxRequest,
    options?: RequestSignalOptions
  ): Promise<ActivateReferralTxResponse> {
    const payload = ActivateReferralTxRequestSchema.parse(request);
    return post(
      this.http,
      "/v1/referral/activate-tx",
      ActivateReferralTxResponseSchema,
      payload,
      withRequestSignal(undefined, options)
    );
  }

  async buildActivateReferralTxRequest(
    params: BuildActivateReferralTxRequestWithClientParams,
    options?: RequestSignalOptions
  ): Promise<BuildActivateReferralTxRequestResult> {
    const [permission, snapshot] = await Promise.all([
      params.permission ?? this.getReferralActivationPermission(options),
      params.exchangeAccounts
        ? undefined
        : get(
            this.http,
            "/v1/exchange/snapshot",
            ExchangeSnapshotViewSchema,
            withRequestSignal(undefined, options)
          ),
    ]);

    return buildActivateReferralTxRequest({
      ...params,
      permission,
      exchangeAccounts:
        params.exchangeAccounts ??
        (await referralActivationExchangeAccountsFromSnapshot(
          snapshot!.exchange
        )),
    });
  }
}
