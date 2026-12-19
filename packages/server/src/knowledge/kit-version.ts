/**
 * The kit's version, recorded in a base's `.omniscient/kit.json` by init and upgrade, so an older
 * Omniscient never rolls a base back to an older kit (ADR 0043). Bump it with every change to
 * `packages/server/kit/`, and set KIT_HASH to the value kit.test.ts prints: the test fails until
 * both match the kit.
 */
export const KIT_VERSION = 5;

/** sha256 of the kit's files (`kitHash`) for KIT_VERSION. */
export const KIT_HASH = 'c0e326d021cc5165b8d310b3163c971aaac0547cc3601b636a3a4807743bba9b';
