import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Address } from "@solana/kit";

/** An additional SBF program loaded into the LiteSVM instance. */
export interface SdkLocalnetProgram {
  readonly programId: Address;
  readonly path: string;
}

export interface SdkLocalnetProgramPaths {
  phoenixEternal: string;
  ember: string;
  hawkeye?: string;
  flight?: string;
  flicker?: string;
}

export interface FindSdkLocalnetProgramPathsOptions {
  repoRoot?: string;
  programPaths?: Partial<SdkLocalnetProgramPaths>;
}

const REQUIRED_PROGRAM_ARTIFACT_ENV = "RISE_SDK_LOCALNET_REQUIRE_PROGRAMS";
const PHOENIX_REPO_ROOT_ENV = "PHOENIX_REPO_ROOT";
const ETERNAL_PROGRAM_ENV = "RISE_SDK_LOCALNET_ETERNAL_SO";
const EMBER_PROGRAM_ENV = "RISE_SDK_LOCALNET_EMBER_SO";
const HAWKEYE_PROGRAM_ENV = "RISE_SDK_LOCALNET_HAWKEYE_SO";
const FLIGHT_PROGRAM_ENV = "RISE_SDK_LOCALNET_FLIGHT_SO";
const FLICKER_PROGRAM_ENV = "RISE_SDK_LOCALNET_FLICKER_SO";
const MAINNET_BPF_PROGRAMS_ENV = "PHOENIX_MAINNET_BPF_PROGRAMS";

export const isSdkLocalnetVmRequired = (): boolean =>
  process.env[REQUIRED_PROGRAM_ARTIFACT_ENV] === "1" ||
  process.env[REQUIRED_PROGRAM_ARTIFACT_ENV] === "true";

const assertMainnetBpfModeNotRequested = (): void => {
  const value = process.env[MAINNET_BPF_PROGRAMS_ENV];
  if (value === "1" || value === "true") {
    throw new Error(
      `${MAINNET_BPF_PROGRAMS_ENV}=${value} cached mainnet BPF mode is currently Rust-only; unset ${MAINNET_BPF_PROGRAMS_ENV} and provide local SBF artifacts (via \`mise build-sbf\` or RISE_SDK_LOCALNET_*_SO) for @ellipsis-labs/rise/litesvm.`
    );
  }
};

export const findSdkLocalnetProgramPaths = (
  options: FindSdkLocalnetProgramPathsOptions = {}
): SdkLocalnetProgramPaths | null => {
  assertMainnetBpfModeNotRequested();
  const explicit = explicitProgramPaths(options.programPaths);
  if (explicit) {
    return allProgramPathsExist(explicit) ? explicit : null;
  }

  for (const candidate of defaultProgramPathCandidates(options.repoRoot)) {
    if (allProgramPathsExist(candidate)) {
      return candidate;
    }
  }

  return null;
};

export const resolveSdkLocalnetProgramPaths = (
  options: FindSdkLocalnetProgramPathsOptions = {}
): SdkLocalnetProgramPaths => {
  const programPaths = findSdkLocalnetProgramPaths(options);
  if (programPaths) {
    return programPaths;
  }

  throw new Error(
    [
      "Missing local SBF program artifacts for the Rise SDK localnet harness.",
      "Run `mise build-sbf` from the repository root, or pass explicit program paths.",
      `Overrides: ${ETERNAL_PROGRAM_ENV}=... ${EMBER_PROGRAM_ENV}=... ${PHOENIX_REPO_ROOT_ENV}=...`,
    ].join(" ")
  );
};

const explicitProgramPaths = (
  programPaths?: Partial<SdkLocalnetProgramPaths>
): SdkLocalnetProgramPaths | null => {
  const phoenixEternal =
    programPaths?.phoenixEternal ?? process.env[ETERNAL_PROGRAM_ENV];
  const ember = programPaths?.ember ?? process.env[EMBER_PROGRAM_ENV];
  const hawkeye = programPaths?.hawkeye ?? process.env[HAWKEYE_PROGRAM_ENV];
  const flight = programPaths?.flight ?? process.env[FLIGHT_PROGRAM_ENV];
  const flicker = programPaths?.flicker ?? process.env[FLICKER_PROGRAM_ENV];

  if (!phoenixEternal && !ember && !hawkeye && !flight && !flicker) {
    return null;
  }

  return {
    phoenixEternal: resolveRequiredPath(phoenixEternal, ETERNAL_PROGRAM_ENV),
    ember: resolveRequiredPath(ember, EMBER_PROGRAM_ENV),
    ...(hawkeye ? { hawkeye: resolve(hawkeye) } : {}),
    ...(flight ? { flight: resolve(flight) } : {}),
    ...(flicker ? { flicker: resolve(flicker) } : {}),
  };
};

const resolveRequiredPath = (
  value: string | undefined,
  envName: string
): string => {
  if (!value) {
    throw new Error(`Missing SDK localnet program path for ${envName}`);
  }
  return resolve(value);
};

const allProgramPathsExist = (programPaths: SdkLocalnetProgramPaths): boolean =>
  existsSync(programPaths.phoenixEternal) &&
  existsSync(programPaths.ember) &&
  (programPaths.hawkeye === undefined || existsSync(programPaths.hawkeye)) &&
  (programPaths.flight === undefined || existsSync(programPaths.flight)) &&
  (programPaths.flicker === undefined || existsSync(programPaths.flicker));

const defaultProgramPathCandidates = (
  repoRoot?: string
): SdkLocalnetProgramPaths[] => {
  const roots = new Set(
    [
      repoRoot,
      process.env[PHOENIX_REPO_ROOT_ENV],
      process.cwd(),
      resolve(process.cwd(), "../.."),
      resolve(moduleDirectory(), "../../.."),
      resolve(moduleDirectory(), "../../../.."),
    ]
      .filter((candidate): candidate is string => Boolean(candidate))
      .map((candidate) => resolve(candidate))
  );
  const candidates: SdkLocalnetProgramPaths[] = [];

  for (const root of roots) {
    candidates.push(
      {
        phoenixEternal: resolve(
          root,
          "programs/target/deploy/phoenix_eternal.so"
        ),
        ember: resolve(root, "programs/target/deploy/phoenix_ember_program.so"),
        ...optionalProgramPath(
          "hawkeye",
          root,
          "programs/target/deploy/phoenix_hawkeye.so"
        ),
        ...optionalProgramPath(
          "flight",
          root,
          "programs/target/deploy/phoenix_flight.so"
        ),
        ...optionalProgramPath(
          "flicker",
          root,
          "programs/target/deploy/phoenix_flicker.so"
        ),
      },
      {
        phoenixEternal: resolve(root, "target/deploy/phoenix_eternal.so"),
        ember: resolve(root, "target/deploy/phoenix_ember_program.so"),
        ...optionalProgramPath(
          "hawkeye",
          root,
          "target/deploy/phoenix_hawkeye.so"
        ),
        ...optionalProgramPath(
          "flight",
          root,
          "target/deploy/phoenix_flight.so"
        ),
        ...optionalProgramPath(
          "flicker",
          root,
          "target/deploy/phoenix_flicker.so"
        ),
      },
      {
        phoenixEternal: resolve(
          root,
          "programs/eternal/target/deploy/phoenix_eternal.so"
        ),
        ember: resolve(
          root,
          "programs/ember/target/deploy/phoenix_ember_program.so"
        ),
        ...optionalProgramPath(
          "hawkeye",
          root,
          "programs/phoenix-hawkeye/target/deploy/phoenix_hawkeye.so"
        ),
        ...optionalProgramPath(
          "flight",
          root,
          "programs/flight/target/deploy/phoenix_flight.so"
        ),
        ...optionalProgramPath(
          "flicker",
          root,
          "programs/flicker/target/deploy/phoenix_flicker.so"
        ),
      }
    );
  }

  return candidates;
};

const optionalProgramPath = <Key extends "hawkeye" | "flight" | "flicker">(
  key: Key,
  root: string,
  path: string
): Partial<Pick<SdkLocalnetProgramPaths, Key>> => {
  const resolved = resolve(root, path);
  return existsSync(resolved)
    ? ({ [key]: resolved } as Pick<SdkLocalnetProgramPaths, Key>)
    : {};
};

const moduleDirectory = (): string => dirname(fileURLToPath(import.meta.url));
