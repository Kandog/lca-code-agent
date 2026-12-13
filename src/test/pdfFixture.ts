/** Test fixtures shared by the PDF tests. */

/**
 * A one-page 200 x 100 pt PDF: a blue-filled box with a red 2 pt border, a line, "Hello" in red Helvetica 12,
 * and a 2 x 2 pixel RGB image.
 */
export function tinyPdf(): Buffer {
  const content =
    '0 0 1 rg 1 0 0 RG 2 w 20 20 60 40 re B\n' + // box: x 20..80, y (bottom-up) 20..60
    '0 0 0 RG 1 w 100 50 m 180 50 l S\n' + // line at y=50 from the bottom
    'BT /F1 12 Tf 1 0 0 rg 100 70 Td (Hello) Tj ET\n' +
    'q 40 0 0 20 120 10 cm /Im1 Do Q\n'; // image: x 120..160, y (bottom-up) 10..30
  const pixels = '\xff\x00\x00\x00\xff\x00\x00\x00\xff\xff\xff\xff';
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R ' +
      '/Resources << /Font << /F1 5 0 R >> /XObject << /Im1 6 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${pixels.length} >>\nstream\n${pixels}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
