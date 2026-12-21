/**
 * The kit's version, recorded in a base's `.omniscient/kit.json` by init and upgrade, so an older
 * Omniscient never rolls a base back to an older kit (ADR 0043). Bump it with every change to
 * `packages/server/kit/`, and set KIT_HASH to the value kit.test.ts prints: the test fails until
 * both match the kit.
 */
export const KIT_VERSION = 12;

/** sha256 of the kit's files (`kitHash`) for KIT_VERSION. */
export const KIT_HASH = 'd1f925b7076caf96c831fdf768c815b72bbe5e436b002e407e055c45ac21ac41';
