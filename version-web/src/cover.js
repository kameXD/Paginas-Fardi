import JSZip from "jszip";

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const WP = "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing";
const PKG = "http://schemas.openxmlformats.org/package/2006/relationships";
const CT = "http://schemas.openxmlformats.org/package/2006/content-types";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const CONTENT_TYPES = "[Content_Types].xml";

function parseXml(source) {
  const doc = new DOMParser().parseFromString(source, "application/xml");
  if (doc.doctype || doc.getElementsByTagNameNS("*", "parsererror").length) {
    throw new Error("El documento contiene XML no compatible.");
  }
  return doc;
}

async function readXml(zip, path) {
  const part = zip.file(path);
  if (!part) throw new Error(`Falta una parte de Word: ${path}.`);
  return parseXml(await part.async("string"));
}

function resolvePart(from, target) {
  const base = new URL(encodeURI(from), "https://package.invalid/");
  const url = new URL(target, base);
  if (url.origin !== base.origin || url.search || url.hash) {
    throw new Error("La ruta de una parte de Word no es compatible.");
  }
  return decodeURIComponent(url.pathname.slice(1));
}

function relationships(doc) {
  return [...doc.getElementsByTagNameNS(PKG, "Relationship")];
}

async function openPackage(data) {
  const zip = await JSZip.loadAsync(data);
  const rootRels = await readXml(zip, "_rels/.rels");
  const main = relationships(rootRels).find((node) =>
    node.getAttribute("Type") === `${R}/officeDocument` &&
    node.getAttribute("TargetMode") !== "External"
  );
  if (!main) throw new Error("Se requiere un DOCX estándar de Word (OOXML Transitional).");
  if (relationships(rootRels).some((node) => node.getAttribute("Type").endsWith("/digital-signature/origin"))) {
    throw new Error("Usa una copia del DOCX sin firma digital.");
  }
  const path = resolvePart("", main.getAttribute("Target"));
  const types = await readXml(zip, CONTENT_TYPES);
  const mainType = [...types.getElementsByTagNameNS(CT, "Override")].find((node) =>
    decodeURIComponent(node.getAttribute("PartName")) === `/${path}`
  );
  if (mainType?.getAttribute("ContentType") !== `${DOCX}.main+xml`) {
    throw new Error("El archivo debe ser un documento .docx sin macros.");
  }
  const document = await readXml(zip, path);
  const body = document.getElementsByTagNameNS(W, "body")[0];
  if (!body || document.documentElement.namespaceURI !== W) {
    throw new Error("El documento no contiene un cuerpo de Word compatible.");
  }
  const split = path.lastIndexOf("/") + 1;
  const dir = path.slice(0, split);
  const relsPath = `${dir}_rels/${path.slice(split)}.rels`;
  const rels = zip.file(relsPath)
    ? await readXml(zip, relsPath)
    : parseXml(`<Relationships xmlns="${PKG}"/>`);
  return { zip, path, dir, document, body, types, relsPath, rels };
}

export async function readCover(file) {
  if (!/\.docx$/i.test(file.name)) throw new Error("Selecciona un archivo .docx.");
  const data = await file.arrayBuffer();
  try {
    await openPackage(data);
  } catch (error) {
    throw new Error(`Comprueba que el DOCX esté íntegro y sin contraseña. ${error.message}`);
  }
  return { name: file.name, data };
}

function addRelationship(pkg, id, type, target) {
  const element = pkg.rels.createElementNS(PKG, "Relationship");
  element.setAttribute("Id", id);
  element.setAttribute("Type", `${R}/${type}`);
  element.setAttribute("Target", target);
  pkg.rels.documentElement.append(element);
}

function addPart(pkg, id, extension, type, contentType, data) {
  const target = `hojas-en-orden/${id}.${extension}`;
  const path = pkg.dir + target;
  pkg.zip.file(path, data);
  addRelationship(pkg, id, type, target);
  const override = pkg.types.createElementNS(CT, "Override");
  override.setAttribute("PartName", `/${encodeURI(path)}`);
  override.setAttribute("ContentType", contentType);
  pkg.types.documentElement.append(override);
}

function finishCover(base) {
  const last = base.body.lastElementChild;
  const section = last?.namespaceURI === W && last.localName === "sectPr"
    ? last
    : base.body.appendChild(base.document.createElementNS(W, "w:sectPr"));
  let paragraph = section.previousElementSibling;
  let props = paragraph?.getElementsByTagNameNS(W, "pPr")[0];
  if (paragraph?.namespaceURI !== W || paragraph.localName !== "p" ||
      props?.getElementsByTagNameNS(W, "sectPr").length) {
    paragraph = base.document.createElementNS(W, "w:p");
    base.body.insertBefore(paragraph, section);
    props = base.document.createElementNS(W, "w:pPr");
    const spacing = base.document.createElementNS(W, "w:spacing");
    for (const [name, value] of Object.entries({ before: "0", after: "0", line: "20", lineRule: "exact" })) {
      spacing.setAttributeNS(W, `w:${name}`, value);
    }
    props.append(spacing);
    paragraph.append(props);
  } else if (!props || props.parentNode !== paragraph) {
    props = base.document.createElementNS(W, "w:pPr");
    paragraph.prepend(props);
  }
  // In paragraph properties, sectPr precedes any tracked pPr change.
  const change = [...props.children].find((node) => node.namespaceURI === W && node.localName === "pPrChange");
  props.insertBefore(section, change ?? null);
}

async function drawingIds(base) {
  const used = new Set();
  for (const part of Object.values(base.zip.files)) {
    if (part.dir || !part.name.endsWith(".xml")) continue;
    const source = await part.async("string");
    if (!source.includes(WP) || !source.includes("docPr")) continue;
    for (const node of parseXml(source).getElementsByTagNameNS(WP, "docPr")) {
      used.add(Number(node.getAttribute("id")));
    }
  }
  return used;
}

export async function appendPhotos(cover, photos) {
  const [base, insert] = await Promise.all([openPackage(cover.data), openPackage(photos)]);
  const used = new Set(relationships(base.rels).map((rel) => rel.getAttribute("Id")));
  let nextId = 0;
  const idFor = (extension) => {
    let id;
    do {
      id = `rIdHojasEnOrden${++nextId}`;
    } while (used.has(id) || base.zip.file(`${base.dir}hojas-en-orden/${id}.${extension}`));
    return id;
  };
  const media = new Map();
  for (const rel of relationships(insert.rels)) {
    if (rel.getAttribute("Type") !== `${R}/image`) continue;
    const path = resolvePart(insert.path, rel.getAttribute("Target"));
    const extension = path.split(".").pop();
    const id = idFor(extension);
    const contentType = extension === "png" ? "image/png" : "image/jpeg";
    addPart(base, id, extension, "image", contentType, await insert.zip.file(path).async("uint8array"));
    media.set(rel.getAttribute("Id"), id);
  }
  const usedDrawings = await drawingIds(base);
  let nextDrawing = 0;
  for (const node of insert.body.getElementsByTagNameNS(WP, "docPr")) {
    do { nextDrawing++; } while (usedDrawings.has(nextDrawing));
    node.setAttribute("id", String(nextDrawing));
  }
  for (const node of insert.body.getElementsByTagNameNS("*", "blip")) {
    node.setAttributeNS(R, "r:embed", media.get(node.getAttributeNS(R, "embed")));
  }

  finishCover(base);
  const photoSection = insert.body.lastElementChild;
  const sectionType = insert.document.createElementNS(W, "w:type");
  sectionType.setAttributeNS(W, "w:val", "nextPage");
  photoSection.prepend(sectionType);

  // Explicit empty headers/footers stop Word from inheriting the cover's.
  for (const kind of ["footer", "header"]) {
    const id = idFor("xml");
    const tag = kind === "header" ? "hdr" : "ftr";
    addPart(base, id, "xml", kind, `application/vnd.openxmlformats-officedocument.wordprocessingml.${kind}+xml`,
      `<w:${tag} xmlns:w="${W}"><w:p/></w:${tag}>`);
    for (const variant of ["even", "default"]) {
      const ref = insert.document.createElementNS(W, `w:${kind}Reference`);
      ref.setAttributeNS(W, "w:type", variant);
      ref.setAttributeNS(R, "r:id", id);
      photoSection.prepend(ref);
    }
  }
  for (const node of insert.body.children) {
    base.body.append(base.document.importNode(node, true));
  }
  const serialize = new XMLSerializer();
  for (const [path, document] of [[base.path, base.document], [base.relsPath, base.rels], [CONTENT_TYPES, base.types]]) {
    base.zip.file(path, serialize.serializeToString(document));
  }
  return base.zip.generateAsync({ type: "blob", mimeType: DOCX, compression: "DEFLATE" });
}
