// ABOUTME: Makes a small document of PDF for a test: pages of lines in one font, with a title in the metadata when the test gives one.
// ABOUTME: The bytes are a document of PDF that each reader of PDF can open. A test gives the lines of each page as text.

export interface PdfDocument {
  /** The lines of text of each page, from the top of the page. A page with no line is a page that an image fills. */
  readonly pages: readonly (readonly string[])[];
  /** The title in the metadata of the document. Without it, the metadata states no title. */
  readonly title?: string;
}

const escaped = (text: string): string => text.replace(/[\\()]/g, '\\$&');

/** The bytes of the document. The text of the file is ASCII, so each code unit is one byte. */
export function pdfDocument(document: PdfDocument): Uint8Array<ArrayBuffer> {
  const font = 3;
  const pageAt = (index: number): number => 4 + 2 * index;
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${document.pages.map((_, index) => `${pageAt(index)} 0 R`).join(' ')}] /Count ${document.pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  document.pages.forEach((lines, index) => {
    const text = ['BT', '/F1 11 Tf', '72 720 Td', '14 TL', ...lines.flatMap((line, at) => (at === 0 ? [`(${escaped(line)}) Tj`] : ['T*', `(${escaped(line)}) Tj`])), 'ET'].join('\n');
    // Use a wide page box so long test lines stay inside the page and PDF.js does not cut their end.
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 2000 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${pageAt(index) + 1} 0 R >>`);
    objects.push(`<< /Length ${text.length} >>\nstream\n${text}\nendstream`);
  });
  objects.push(`<<${document.title === undefined ? '' : ` /Title (${escaped(document.title)})`} >>`);
  let file = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(file.length);
    file += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const start = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  file += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${objects.length} 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return new TextEncoder().encode(file);
}
