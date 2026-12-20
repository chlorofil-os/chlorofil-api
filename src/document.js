export const limits = { maxDocumentBytes: 4194304, maxDepth: 128, pollMinSeconds: 30 };
export const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export class Problem extends Error {
  constructor(status, code, title, extra = {}) {
    super(title);
    this.body = { status, type: "urn:chlorofil:problem:" + code, title, ...extra };
  }
}

export function invalid(detail, pointer = "") {
  throw new Problem(400, "validation-failed", "Invalid request", { errors: [{ pointer, detail }] });
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function tooLarge() {
  throw new Problem(413, "payload-too-large", "Document exceeds 4 MiB");
}

/** Validate the envelope and tree. Card data and unknown fields belong to the client. */
export async function readDocument(req) {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
    invalid("Expected application/json");
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limits.maxDocumentBytes) tooLarge();
    chunks.push(chunk);
  }
  let doc;
  try {
    doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    invalid("Expected UTF-8 JSON");
  }
  if (!object(doc) || doc.tree?.id !== "root") invalid("Expected root card", "/tree");
  if ("ui" in doc && !object(doc.ui)) invalid("Expected object", "/ui");
  delete doc.meta;
  const seen = new Set();
  const now = new Date().toISOString();

  function visit(card, path, depth) {
    if (depth > limits.maxDepth) invalid("Tree too deep", path);
    if (!object(card) || typeof card.id !== "string" || (card.id !== "root" && !uuid.test(card.id)))
      invalid("Invalid card ID", path + "/id");
    if (seen.has(card.id)) {
      throw new Problem(409, "id-conflict", "Duplicate card ID", { cardId: card.id });
    }
    seen.add(card.id);
    if (
      typeof card.title !== "string" ||
      [...card.title].length > 200 ||
      typeof card.autoTitle !== "boolean" ||
      typeof card.type !== "string" ||
      !card.type ||
      [...card.type].length > 64 ||
      !("data" in card) ||
      !Array.isArray(card.children)
    )
      invalid("Invalid card", path);
    card.createdAt ??= now;
    card.updatedAt ??= now;
    card.children.forEach((child, i) => visit(child, path + "/children/" + i, depth + 1));
  }

  visit(doc.tree, "/tree", 0);
  let json;
  try {
    json = JSON.stringify(doc);
  } catch {
    invalid("JSON nesting too deep");
  }
  if (Buffer.byteLength(json) > limits.maxDocumentBytes) tooLarge();
  return json;
}
