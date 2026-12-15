/** Standard y-protocols sync and awareness frame types (matching y-websocket). */
export const MESSAGE_SYNC = 0;
export const MESSAGE_AWARENESS = 1;

/** Extensions to the standard Yjs sync/awareness frames. A barrier carries the
 * complete captured update (including its delete set), never just clocks. */
export const MESSAGE_PERSIST = 2;
export const MESSAGE_PERSIST_RESULT = 3;
