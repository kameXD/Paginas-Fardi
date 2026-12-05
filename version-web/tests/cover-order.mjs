import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { BorderStyle, Document, Footer, Header, ImageRun, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } from "docx";
import JSZip from "jszip";

const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH || "/usr/bin/chromium",
  headless: true,
  args: ["--no-sandbox"],
});
try {
  const page = await browser.newPage({ viewport: { width: 1300, height: 920 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let confirmation;
  page.on("dialog", async (dialog) => {
    confirmation = dialog.message();
    await dialog.accept();
  });
  await page.goto(process.env.APP_URL || "http://localhost:5173");
  const sources = await page.evaluate(() => Array.from({ length: 32 }, (_, index) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 40;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = `rgb(${index * 7},80,150)`;
    ctx.fillRect(0, 0, 40, 40);
    return canvas.toDataURL().split(",")[1];
  }));
  const photos = sources.map((source, index) => ({
    name: `foto-${index + 1}.png`,
    mimeType: "image/png",
    buffer: Buffer.from(source, "base64"),
  }));
  const file = (name, buffer) => ({
    name, buffer, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
  const cover = await Packer.toBuffer(new Document({
    sections: [{
      properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1440, bottom: 1440 } } },
      headers: { default: new Header({ children: [new Paragraph("Encabezado de portada")] }) },
      footers: { default: new Footer({ children: [new Paragraph("Pie de portada")] }) },
      children: [
        new Paragraph({
          children: [new TextRun({ text: "Portada editable", font: "Arial", bold: true, color: "AA0033", size: 36 })],
        }),
        new Table({ width: { size: 50, type: WidthType.PERCENTAGE }, rows: [new TableRow({ children: [
          new TableCell({ width: { size: 3600, type: WidthType.DXA }, borders: { top: { style: BorderStyle.SINGLE, size: 8 } }, children: [new Paragraph("Celda de portada")] }),
        ] })] }),
        new Paragraph({ children: [new ImageRun({
          type: "png", data: photos[0].buffer, transformation: { width: 40, height: 40 },
        })] }),
        new Paragraph({ text: "Segunda página de portada", pageBreakBefore: true }),
      ],
    }],
  }));
  const replacement = await Packer.toBuffer(new Document({
    sections: [{ children: [new Paragraph("Portada de reemplazo")] }],
  }));
  await page.locator("#files").setInputFiles(photos);
  const cards = page.locator(".card");
  await page.waitForFunction(() => document.querySelectorAll(".card").length === 32);
  const names = () => page.locator(".filename").allTextContents();
  const initial = await names();
  for (const index of [0, 1, 31]) {
    const input = cards.nth(index).locator('input[aria-label^="Número de"]');
    await input.fill(index === 31 ? "2" : "8");
    await input.dispatchEvent("change");
  }
  const card = (index) => cards.filter({ has: page.getByText(photos[index].name, { exact: true }) });
  async function startDrag(source) {
    await source.scrollIntoViewIfNeeded();
    const box = await source.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
  }
  async function approach(destination, x, y) {
    const box = await destination.boundingBox();
    await page.mouse.move(box.x + x * box.width, box.y + y * box.height, { steps: 12 });
    await page.waitForSelector(".drop-target");
  }
  async function dragToEnd(from, to, down) {
    await startDrag(from);
    const edge = down ? 900 : 20;
    const startScroll = await page.evaluate(() => scrollY);
    await page.mouse.move(810, edge, { steps: 16 });
    await page.waitForFunction(({ startScroll, down }) =>
      down ? scrollY > startScroll + 40 : scrollY < startScroll - 40,
      { startScroll, down });
    // Keep the pointer near the edge as rows pass under it.
    for (let attempt = 0; attempt < 160; attempt++) {
      const box = await to.boundingBox();
      if (box && (down ? box.y < 650 && box.y > 0 : box.y > 95 && box.y < 550)) break;
      await page.mouse.move(805 + attempt % 2 * 10, edge);
      await page.waitForTimeout(100);
    }
    await approach(to, down ? .92 : .08, .3);
    await page.waitForFunction((index) =>
      [...document.querySelector("#cards").children].indexOf(document.querySelector(".drop-target")) === index,
      down ? 31 : 0);
    await page.mouse.up();
  }
  await dragToEnd(card(0).locator(".thumb"), card(31), true);
  assert.equal((await names()).at(-1), photos[0].name);
  await dragToEnd(card(0).locator(".order-bar"), card(1), false);
  assert.deepEqual(await names(), initial);
  await page.locator("#undoMove").click();
  assert.equal((await names()).at(-1), photos[0].name);
  assert.equal(await page.locator("#undoMove").isDisabled(), true);
  assert.equal(await card(1).locator('input[aria-label^="Número de"]').inputValue(), "8");
  assert.equal(await card(2).locator('input[aria-label^="Número de"]').inputValue(), "");
  await card(1).evaluate((element) => element.scrollIntoView({ block: "center" }));
  await startDrag(card(1).locator(".order-bar"));
  await approach(card(2), .92, .35);
  await page.waitForFunction(() => document.querySelector("#cards").children[1].classList.contains("drop-target"));
  await page.mouse.up();
  assert.deepEqual((await names()).slice(0, 2), [photos[2].name, photos[1].name]);
  assert.match(await page.locator("#issues").textContent(), /orden manual/);
  const expected = await names();
  await page.locator("#confirm").click();
  assert.doesNotMatch(confirmation, /orden manual/);

  async function exportWord() {
    const download = page.waitForEvent("download");
    await page.locator("#word").click();
    const artifact = await download;
    const archive = await JSZip.loadAsync(await readFile(await artifact.path()), { checkCRC32: true });
    const xml = await archive.file("word/document.xml").async("string");
    assert.deepEqual([...xml.matchAll(/descr="(foto-\d+\.png)"/g)].map((match) => match[1]), expected);
    return { archive, xml, artifact };
  }
  assert.doesNotMatch((await exportWord()).xml, /Portada editable/);
  await page.locator("#coverFile").setInputFiles(file("portada.docx", cover));
  await page.waitForFunction(() => document.querySelector("#coverName").textContent === "portada.docx");
  assert.deepEqual(await names(), expected);
  const merged = await exportWord();
  if (process.env.COVER_TEST_OUTPUT) await merged.artifact.saveAs(process.env.COVER_TEST_OUTPUT);
  assert.match(merged.xml, /Portada editable[\s\S]*Celda de portada[\s\S]*Segunda página de portada[\s\S]*descr="foto-/);
  assert.match(merged.xml, /w:ascii="Arial"/);
  assert.match(merged.xml, /w:val="AA0033"/);
  assert.match(merged.xml, /w:w="11906"/);
  assert.match(merged.xml, /w:w="12240"/);
  assert.ok(merged.xml.includes("nextPage"));
  const source = await JSZip.loadAsync(cover);
  for (const [path, part] of Object.entries(source.files)) {
    if (part.dir || ["[Content_Types].xml", "word/document.xml", "word/_rels/document.xml.rels"].includes(path)) continue;
    assert.deepEqual(await merged.archive.file(path).async("nodebuffer"), await part.async("nodebuffer"), path);
  }
  assert.deepEqual(await page.evaluate(async ({ xml, rels, types, paths }) => {
    const parse = (value) => new DOMParser().parseFromString(value, "application/xml");
    const documents = [xml, rels, types].map(parse);
    const problems = [];
    for (const doc of documents) if (doc.querySelector("parsererror")) problems.push("XML inválido");
    const ids = [...documents[0].getElementsByTagNameNS("*", "docPr")].map((node) => node.getAttribute("id"));
    if (new Set(ids).size !== ids.length) problems.push("Identificadores de dibujo duplicados");
    const relations = [...documents[1].getElementsByTagNameNS("*", "Relationship")];
    const byId = new Map(relations.map((node) => [node.getAttribute("Id"), node.getAttribute("Target")]));
    if (relations.length !== byId.size) problems.push("Relaciones duplicadas");
    for (const node of documents[0].getElementsByTagName("*")) {
      for (const attr of node.attributes) {
        if (!attr.namespaceURI?.endsWith("/relationships")) continue;
        const target = byId.get(attr.value);
        if (!target || !paths.includes(`word/${target}`)) problems.push(attr.value);
      }
    }
    return problems;
  }, {
    xml: merged.xml,
    rels: await merged.archive.file("word/_rels/document.xml.rels").async("string"),
    types: await merged.archive.file("[Content_Types].xml").async("string"),
    paths: Object.keys(merged.archive.files),
  }), []);
  await page.locator("#coverFile").setInputFiles(file("corrupta.docx", Buffer.from("inválida")));
  await page.waitForFunction(() => document.querySelector("#coverStatus").textContent.includes("No se pudo importar"));
  assert.equal(await page.locator("#coverName").textContent(), "portada.docx");
  await page.locator("#coverFile").setInputFiles(file("reemplazo.docx", replacement));
  await page.waitForFunction(() => document.querySelector("#coverName").textContent === "reemplazo.docx");
  assert.match((await exportWord()).xml, /Portada de reemplazo/);
  await page.locator("#removeCover").click();
  assert.equal(await page.locator("#coverName").textContent(), "Sin portada.");
  assert.doesNotMatch((await exportWord()).xml, /Portada de reemplazo/);
  assert.deepEqual(errors, []);
  console.log("PASS: 32 fotografías, arrastre horizontal, entre filas y de extremo a extremo, deshacer, duplicados, sin número, orden DOCX y portada editable de dos páginas.");
} finally {
  await browser.close();
}
