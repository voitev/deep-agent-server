export const DOCX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/**
 * A DOCX file is a ZIP package, so the ZIP local-header signature
 * (`PK\x03\x04`) alone also matches XLSX, PPTX, and plain ZIP archives.
 * Require the main Word part entry name, which is stored in plain text in
 * the ZIP local headers and central directory, before treating a payload
 * as a Word document.
 */
const ZIP_LOCAL_HEADER = [0x50, 0x4b, 0x03, 0x04] as const;
const DOCUMENT_ENTRY_NAME = "word/document.xml";

export function isDocxBuffer(buffer: Buffer): boolean {
  if (
    buffer.length < ZIP_LOCAL_HEADER.length ||
    !ZIP_LOCAL_HEADER.every((byte, index) => buffer[index] === byte)
  ) {
    return false;
  }

  return buffer.includes(DOCUMENT_ENTRY_NAME);
}
