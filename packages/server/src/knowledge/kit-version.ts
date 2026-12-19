/**
 * The kit's version, recorded in a base's `.omniscient/kit.json` by init and upgrade, so an older
 * Omniscient never rolls a base back to an older kit (ADR 0043). Bump it with every change to
 * `packages/server/kit/`, and set KIT_HASH to the value kit.test.ts prints: the test fails until
 * both match the kit.
 */
export const KIT_VERSION = 7;

/** sha256 of the kit's files (`kitHash`) for KIT_VERSION. */
export const KIT_HASH = '4aaa1cc4d124a5b0d63a9e7eab127433b70000313f96496edaa1f4d21e0f17ce';
