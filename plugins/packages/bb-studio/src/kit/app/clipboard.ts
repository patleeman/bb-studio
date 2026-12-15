/** Writes a PNG image blob to the system clipboard, or throws if unsupported. */
export async function copyPngToClipboard(blob: Blob): Promise<void> {
  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
    throw new Error("Copying images isn't supported here.");
  }
  await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}
