import { Document, Packer, Paragraph, ImageRun } from "docx";
import { appendPhotos } from "./cover.js";
import { canvasFor, blobOf, loadImage } from "./images.js";

export async function makeWord(pages, progress = () => {}, cover = null) {
  const children = [];
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    let data, type, w, h;
    if (page.rotation || page.file.type === "image/webp") {
      const c = await canvasFor(page);
      w = c.width;
      h = c.height;
      data = await (await blobOf(c)).arrayBuffer();
      c.width = c.height = 1;
      type = "png";
    } else {
      const image = await loadImage(page.file);
      w = image.width;
      h = image.height;
      data = await page.file.arrayBuffer();
      type = page.file.type === "image/jpeg" ? "jpg" : "png";
    }
    const scale = Math.min(720 / w, 912 / h);
    children.push(
      new Paragraph({
        pageBreakBefore: i > 0,
        spacing: { before: 0, after: 0, line: 240 },
        children: [
          new ImageRun({
            data,
            type,
            transformation: {
              width: Math.max(1, Math.floor(w * scale)),
              height: Math.max(1, Math.floor(h * scale)),
            },
            altText: {
              title: `Página ${page.number ?? "sin número"}`,
              description: page.file.name,
              name: page.file.name,
            },
          }),
        ],
      }),
    );
    progress(i + 1, pages.length);
  }
  const doc = new Document({
    sections: [
      {
        properties: {
          page: {
            size: { width: 12240, height: 15840 },
            margin: { top: 720, bottom: 720, left: 720, right: 720 },
          },
        },
        children,
      },
    ],
  });
  if (!cover) return Packer.toBlob(doc);
  return appendPhotos(cover, await Packer.toArrayBuffer(doc));
}
