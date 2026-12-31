export enum TraderPreferenceKind {
  DisableCollateralSweep = 0,
  DisablePositionAuthoritySwap = 1,
  DisableCollateralDeposit = 2,
}

export const TRADER_PREFERENCE_DISABLE_COLLATERAL_SWEEP: number =
  1 << TraderPreferenceKind.DisableCollateralSweep;

export const TRADER_PREFERENCE_DISABLE_POSITION_AUTHORITY_SWAP: number =
  1 << TraderPreferenceKind.DisablePositionAuthoritySwap;

export const TRADER_PREFERENCE_DISABLE_COLLATERAL_DEPOSIT: number =
  1 << TraderPreferenceKind.DisableCollateralDeposit;

export const TRADER_PREFERENCE_VALID_MASK: number =
  TRADER_PREFERENCE_DISABLE_COLLATERAL_SWEEP |
  TRADER_PREFERENCE_DISABLE_POSITION_AUTHORITY_SWAP |
  TRADER_PREFERENCE_DISABLE_COLLATERAL_DEPOSIT;

export const ALL_TRADER_PREFERENCE_KINDS: readonly TraderPreferenceKind[] = [
  TraderPreferenceKind.DisableCollateralSweep,
  TraderPreferenceKind.DisablePositionAuthoritySwap,
  TraderPreferenceKind.DisableCollateralDeposit,
] as const;

export interface TraderPreferences {
  disableCollateralSweep: boolean;
  disablePositionAuthoritySwap: boolean;
  disableCollateralDeposit: boolean;
}

export interface TraderPreferenceFlags {
  bits: number;
  reservedBits: number;
  hasReservedBits: boolean;
  enabled: TraderPreferenceKind[];
  preferences: TraderPreferences;
}

export const traderPreferenceBit = (
  preference: TraderPreferenceKind
): number => {
  switch (preference) {
    case TraderPreferenceKind.DisableCollateralSweep:
      return TRADER_PREFERENCE_DISABLE_COLLATERAL_SWEEP;
    case TraderPreferenceKind.DisablePositionAuthoritySwap:
      return TRADER_PREFERENCE_DISABLE_POSITION_AUTHORITY_SWAP;
    case TraderPreferenceKind.DisableCollateralDeposit:
      return TRADER_PREFERENCE_DISABLE_COLLATERAL_DEPOSIT;
  }
};

export const traderPreferenceKey = (
  preference: TraderPreferenceKind
): keyof TraderPreferences => {
  switch (preference) {
    case TraderPreferenceKind.DisableCollateralSweep:
      return "disableCollateralSweep";
    case TraderPreferenceKind.DisablePositionAuthoritySwap:
      return "disablePositionAuthoritySwap";
    case TraderPreferenceKind.DisableCollateralDeposit:
      return "disableCollateralDeposit";
  }
};

export const decodeTraderPreferenceFlags = (
  bits: number
): TraderPreferenceFlags => {
  const preferences: TraderPreferences = {
    disableCollateralSweep:
      (bits & TRADER_PREFERENCE_DISABLE_COLLATERAL_SWEEP) !== 0,
    disablePositionAuthoritySwap:
      (bits & TRADER_PREFERENCE_DISABLE_POSITION_AUTHORITY_SWAP) !== 0,
    disableCollateralDeposit:
      (bits & TRADER_PREFERENCE_DISABLE_COLLATERAL_DEPOSIT) !== 0,
  };
  const enabled = ALL_TRADER_PREFERENCE_KINDS.filter(
    (preference) => (bits & traderPreferenceBit(preference)) !== 0
  );
  const reservedBits = bits & ~TRADER_PREFERENCE_VALID_MASK;

  return {
    bits,
    reservedBits,
    hasReservedBits: reservedBits !== 0,
    enabled,
    preferences,
  };
};

export const encodeTraderPreferences = (
  preferences: readonly TraderPreferenceKind[]
): number =>
  preferences.reduce(
    (bits, preference) => bits | traderPreferenceBit(preference),
    0
  );
