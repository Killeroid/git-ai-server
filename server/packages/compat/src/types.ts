/** Structurally identical to `@gitai/core`'s `JsonValue`; declared here so `@gitai/compat` does not depend on
 * `@gitai/core` (09 section 5.4). */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue };
