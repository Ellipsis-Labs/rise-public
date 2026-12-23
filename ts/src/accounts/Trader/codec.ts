import { ACCOUNT_DISCRIMINANTS } from "@/core/discriminants";
import type { Decoder } from "@solana/kit";
import {
  getConstantDecoder,
  getHiddenPrefixDecoder,
  getStructDecoder,
  getU16Decoder,
  getU32Decoder,
  getU64Decoder,
  getU8Decoder,
  transformDecoder,
} from "@solana/kit";
import {
  CONDITIONAL_ORDER_BITS_LEN,
  getFixedArrayDecoder,
  getOccupiedConditionalOrderIndices,
  getSequenceNumberDecoder,
  getTraderAddressDecoder,
  getTraderEntriesDecoder,
  getTraderStateDecoder,
  getAuthorityDecoder,
} from "../internal";
import { decodeTraderPreferenceFlags } from "./preferences";
import type { Trader } from "./types";

export const getTraderDecoder = (): Decoder<Trader> =>
  transformDecoder(
    getHiddenPrefixDecoder(
      getStructDecoder([
        ["sequenceNumber", getSequenceNumberDecoder()],
        ["key", getTraderAddressDecoder()],
        ["authority", getAuthorityDecoder()],
        ["state", getTraderStateDecoder()],
        ["_padding0", getFixedArrayDecoder(getU8Decoder, 8)],
        ["maxPositions", getU32Decoder()],
        ["traderPreferenceBits", getU32Decoder()],
        ["positionAuthority", getAuthorityDecoder()],
        ["numMarketsWithSplines", getU16Decoder()],
        ["traderPdaIndex", getU8Decoder()],
        ["traderSubaccountIndex", getU8Decoder()],
        ["fundingKey", getAuthorityDecoder()],
        ["_padding1", getFixedArrayDecoder(getU8Decoder, 4)],
        ["lastDepositSlot", getU64Decoder()],
        [
          "conditionalOrderBits",
          getFixedArrayDecoder(getU8Decoder, CONDITIONAL_ORDER_BITS_LEN),
        ],
        ["entries", getTraderEntriesDecoder()],
      ]),
      [getConstantDecoder(ACCOUNT_DISCRIMINANTS.TRADER)]
    ),
    ({
      _padding0,
      _padding1,
      conditionalOrderBits,
      traderPreferenceBits,
      entries,
      ...trader
    }) => {
      const traderPreferenceFlags =
        decodeTraderPreferenceFlags(traderPreferenceBits);
      return {
        ...trader,
        traderPreferenceBits,
        traderPreferenceFlags,
        preferences: traderPreferenceFlags.preferences,
        disableCollateralSweep:
          traderPreferenceFlags.preferences.disableCollateralSweep,
        disablePositionAuthoritySwap:
          traderPreferenceFlags.preferences.disablePositionAuthoritySwap,
        disableCollateralDeposit:
          traderPreferenceFlags.preferences.disableCollateralDeposit,
        positions: entries.positions,
        nativeSolCollateral: entries.nativeSolCollateral,
        spotCollaterals: entries.spotCollaterals,
        lockedDeposit: entries.lockedDeposit,
        conditionalOrderBits,
        occupiedConditionalOrderIndices:
          getOccupiedConditionalOrderIndices(conditionalOrderBits),
      };
    }
  );

export const decodeTrader = (
  bytes: Uint8Array | Readonly<Uint8Array>
): Trader => getTraderDecoder().decode(bytes);
