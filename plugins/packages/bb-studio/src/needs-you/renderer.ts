// The approval ask's renderer id and question id, shared by the server
// (src/needs-you/contract.ts) and the app's form, without the plugin SDK's
// root (the app bundle never imports it).

/** The renderer Studio's app (and the phone) draw an approval ask with: the core question shape, one question. */
export const APPROVAL_ASK_RENDERER = "approval-ask";
export const APPROVAL_ASK_QUESTION_ID = "answer";
