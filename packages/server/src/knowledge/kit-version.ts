/**
 * The kit's version, recorded in a base's `.omniscient/kit.json` by init and upgrade, so an older
 * Omniscient never rolls a base back to an older kit (ADR 0043). Bump it with every change to
 * `packages/server/kit/`, and set KIT_HASH to the value kit.test.ts prints: the test fails until
 * both match the kit.
 */
export const KIT_VERSION = 6;

/** sha256 of the kit's files (`kitHash`) for KIT_VERSION. */
export const KIT_HASH = '52517e8c23b97ba4b47b5340024d201e6cb4b6292b8554a27a8cad9c32c65eaf';
