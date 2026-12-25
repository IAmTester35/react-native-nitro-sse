import { createNitroSse } from './createNitroSse.native';
import { createUseNitroSse, type UseNitroSse } from './useNitroSse';

export * from './sharedExports';
export { createNitroSse };
/**
 * Automatically handles client instantiation, listener attachment, state tracking, and lifecycle disposal on unmount.
 *
 * @param options SSE configuration options, callbacks, and custom event handlers.
 * @returns State, client instance, and imperative control methods.
 */
export const useNitroSse: UseNitroSse =
  /* #__PURE__ */ createUseNitroSse(createNitroSse);
