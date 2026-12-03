#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { getDb } from "@scalius/database/client";
import { importProducts, importProductImages } from "@scalius/core/modules/store-transfer";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { importMediaFromUrl } from "../src/routes/admin/media-url-import";
import { mapShopifyProducts, SHOPIFY_PRODUCT_COLUMNS } from "@scalius/shared/store-transfer/shopify-products";
import { parseCsv, toCsv } from "@scalius/shared/store-transfer/csv";
import { ColumnIndex, parseImportDecimal, type CsvTable } from "@scalius/shared/store-transfer/values";
import { productImageJobs, PRODUCT_IMAGE_BATCH_DEFAULT, PRODUCT_IMPORT_BATCH_DEFAULT } from "@scalius/shared/store-transfer/products";
import type { ProductImportItem } from "@scalius/shared/store-transfer/products";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const defaultCatalog = join(homedir(), "Downloads", "bdsite-2026-12-03.csv");
const defaultDetails = join(homedir(), "Downloads", "Scrape-page-details-from-bdsite.net--2--2026-12-03.csv");
const defaultOutput = join(homedir(), "Downloads", "anjum-emart-shopify-seed.csv");

function option(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? fallback : process.argv[index + 1] ?? "";
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function fromRoot(path: string): string {
  return isAbsolute(path) ? path : resolve(root, path);
}

function localDatabaseId(): string {
  const configPath = join(root, "apps/api/wrangler.jsonc");
  const config = readFileSync(configPath, "utf8").replace(/(?<!https?:)\/\/[^\n]*/g, "");
  const id = (JSON.parse(config) as { d1_databases?: Array<{ database_id?: string }> }).d1_databases?.[0]?.database_id;
  if (!id) throw new Error(`${configPath} has no d1_databases[0].database_id.`);
  return id;
}

function tableFromCsv(path: string): CsvTable {
  const records = parseCsv(readFileSync(path, "utf8")).records;
  const header = records[0];
  if (!header) throw new Error(`${path} is empty.`);
  return {
    headers: header.fields,
    rows: records.slice(1).map((record) => ({ line: record.line, cells: record.fields })),
  };
}

function required(index: ColumnIndex, cells: readonly string[], name: string, line: number): string {
  const value = index.get(cells, name);
  if (!value) throw new Error(`Line ${line}: ${name} is blank.`);
  return value;
}

function canonicalUrl(raw: string, line: number): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Line ${line}: invalid product URL "${raw}".`);
  }
  if (url.protocol !== "https:") throw new Error(`Line ${line}: product URLs must use HTTPS.`);
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;").replaceAll("'", "&#39;");
}

function descriptionHtml(details: string, description: string): string {
  return [details, description]
    .filter((text) => text.trim())
    .map((text) => text.trim().split(/\r?\n\s*\r?\n/).map((paragraph) => {
      const lines = paragraph.split(/\r?\n/).map((line) => escapeHtml(line.trim())).filter(Boolean);
      return lines.length > 0 ? `<p>${lines.join("<br>")}</p>` : "";
    }).filter(Boolean).join(""))
    .join("");
}

function productHandle(url: string, line: number): string {
  const segment = new URL(url).pathname.split("/").filter(Boolean).pop();
  if (!segment) throw new Error(`Line ${line}: product URL has no handle.`);
  const raw = decodeURIComponent(segment).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!raw) throw new Error(`Line ${line}: product URL has no usable handle.`);
  if (raw.length <= 100) return raw;
  const suffix = createHash("sha256").update(raw).digest("hex").slice(0, 8);
  return `${raw.slice(0, 91).replace(/-+$/g, "")}-${suffix}`;
}

function productRows(catalog: CsvTable, details: CsvTable): string[][] {
  const catalogColumns = new ColumnIndex(catalog.headers);
  const detailColumns = new ColumnIndex(details.headers);
  for (const name of ["product-page", "thumbnail", "price", "price-without-discount", "product-name"]) {
    if (!catalogColumns.has(name)) throw new Error(`Catalog CSV is missing the "${name}" column.`);
  }
  for (const name of ["product-page", "product-details", "description"]) {
    if (!detailColumns.has(name)) throw new Error(`Details CSV is missing the "${name}" column.`);
  }

  const byUrl = new Map<string, { details: string; description: string; line: number }>();
  for (const row of details.rows) {
    const url = canonicalUrl(required(detailColumns, row.cells, "product-page", row.line), row.line);
    if (byUrl.has(url)) throw new Error(`Details CSV has duplicate product URL at line ${row.line}: ${url}`);
    byUrl.set(url, {
      details: detailColumns.get(row.cells, "product-details"),
      description: detailColumns.get(row.cells, "description"),
      line: row.line,
    });
  }

  const seen = new Set<string>();
  const products = catalog.rows.map((row) => {
    const page = required(catalogColumns, row.cells, "product-page", row.line);
    const url = canonicalUrl(page, row.line);
    if (seen.has(url)) throw new Error(`Catalog CSV has duplicate product URL at line ${row.line}: ${url}`);
    seen.add(url);
    const scraped = byUrl.get(url);
    if (!scraped) throw new Error(`No details row matches catalog line ${row.line}: ${url}`);
    const title = required(catalogColumns, row.cells, "product-name", row.line);
    const thumbnail = required(catalogColumns, row.cells, "thumbnail", row.line);
    if (new URL(thumbnail).protocol !== "https:") throw new Error(`Line ${row.line}: thumbnail URLs must use HTTPS.`);

    const price = parseImportDecimal(required(catalogColumns, row.cells, "price", row.line));
    const compareAt = parseImportDecimal(catalogColumns.get(row.cells, "price-without-discount"));
    if (!price.ok || price.value === null) throw new Error(`Line ${row.line}: invalid sale price.`);
    if (!compareAt.ok) throw new Error(`Line ${row.line}: invalid compare-at price.`);

    const values: Record<string, string> = {
      Handle: productHandle(url, row.line),
      Title: title,
      "Body (HTML)": descriptionHtml(scraped.details, scraped.description),
      Published: "TRUE",
      "Variant Price": String(price.value),
      "Variant Compare At Price": compareAt.value !== null && compareAt.value > price.value ? String(compareAt.value) : "",
      "Variant Requires Shipping": "TRUE",
      "Image Src": thumbnail,
      "Image Position": "1",
      "Image Alt Text": title,
      Status: "active",
    };
    return SHOPIFY_PRODUCT_COLUMNS.map((column) => values[column] ?? "");
  });

  const missingDetails = [...byUrl.keys()].filter((url) => !seen.has(url));
  if (missingDetails.length > 0) throw new Error(`${missingDetails.length} details rows have no matching catalog product.`);
  if (products.length === 0) throw new Error("No catalog products were found.");
  return products;
}

function csvTableFromRows(rows: string[][]): CsvTable {
  const text = toCsv([SHOPIFY_PRODUCT_COLUMNS, ...rows], { spreadsheetSafe: false });
  const records = parseCsv(text).records;
  return {
    headers: records[0]!.fields,
    rows: records.slice(1).map((record) => ({ line: record.line, cells: record.fields })),
  };
}

function chunks<T>(values: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}

async function main() {
  const catalogPath = fromRoot(option("catalog", defaultCatalog));
  const detailsPath = fromRoot(option("details", defaultDetails));
  const outputPath = fromRoot(option("output", defaultOutput));
  const statePath = fromRoot(option("state", join(root, ".wrangler/state")));
  const catalog = tableFromCsv(catalogPath);
  const details = tableFromCsv(detailsPath);
  const rows = productRows(catalog, details);
  const csv = toCsv([SHOPIFY_PRODUCT_COLUMNS, ...rows], { spreadsheetSafe: false });
  writeFileSync(outputPath, csv, "utf8");

  const miniflare = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: "export default {}",
    resourcePersistencePath: join(statePath, "v3"),
    d1Databases: { DB: localDatabaseId() },
    r2Buckets: { BUCKET: "scalius-media" },
  }) as never);

  try {
    const db = getDb({ DB: await miniflare.getD1Database("DB") } as never);
    const currency = await readStoreCurrency(db);
    const mapped = mapShopifyProducts(csvTableFromRows(rows), { currency });
    if (mapped.stats.failedProducts > 0 || mapped.items.length !== rows.length || mapped.issues.some((issue) => issue.severity === "error")) {
      const errors = mapped.issues.filter((issue) => issue.severity === "error");
      throw new Error(`Import validation failed: ${mapped.stats.failedProducts} invalid products, ${errors.length} row errors: ${JSON.stringify(errors.slice(0, 10))}`);
    }

    const items = mapped.items as ProductImportItem[];
    const preview = [];
    for (const batch of chunks(items, PRODUCT_IMPORT_BATCH_DEFAULT)) {
      preview.push(...(await importProducts(db, { mode: "create", dryRun: true, items: batch })).results);
    }
    const previewFailures = preview.filter((result) => result.status !== "would_create" && result.status !== "would_skip");
    if (previewFailures.length > 0) {
      throw new Error(`Dry run found ${previewFailures.length} products that cannot be seeded: ${JSON.stringify(previewFailures.slice(0, 5))}`);
    }
    if (flag("dry-run")) {
      console.log(JSON.stringify({
        dryRun: true,
        products: items.length,
        variants: mapped.stats.variants,
        images: mapped.stats.images,
        currency: currency.code,
        compareAtPrices: rows.filter((row) => row[SHOPIFY_PRODUCT_COLUMNS.indexOf("Variant Compare At Price")] !== "").length,
        csv: outputPath,
        preview: preview.map((result) => result.status).reduce((counts, status) => ({ ...counts, [status]: ((counts as Record<string, number>)[status] ?? 0) + 1 }), {} as Record<string, number>),
      }, null, 2));
      return;
    }

    const imported = [];
    for (const batch of chunks(items, PRODUCT_IMPORT_BATCH_DEFAULT)) {
      const response = await importProducts(db, { mode: "create", dryRun: false, items: batch });
      imported.push(...response.results);
      if (response.stoppedEarly) throw new Error("Product import stopped early; rerun the command to safely continue.");
    }
    const failed = imported.filter((result) => result.status !== "created" && result.status !== "skipped");
    if (failed.length > 0) throw new Error(`Product import had ${failed.length} failures: ${JSON.stringify(failed.slice(0, 5))}`);

    const byHandle = new Map(imported.flatMap((result) => result.productId && result.slug ? [[result.slug, result.productId] as const] : []));
    const imageJobs = items.flatMap((item) => {
      const productId = byHandle.get(item.handle ?? "");
      const images = productImageJobs(item);
      return productId && images.length > 0 ? [{ productId, images }] : [];
    });
    // Miniflare and Workers types expose incompatible R2/Headers interfaces.
    const bucket = await miniflare.getR2Bucket("BUCKET") as unknown as R2Bucket;
    const imageResults = [];
    for (const batch of chunks(imageJobs, PRODUCT_IMAGE_BATCH_DEFAULT)) {
      const response = await importProductImages(db, { items: batch }, {
        importMedia: async ({ sourceUrl, mediaId, filename }) => {
          const file = await importMediaFromUrl({ db, bucket, sourceUrl, mediaId, ...(filename ? { filename } : {}) });
          return { id: file.id, kind: file.kind };
        },
      });
      imageResults.push(...response.results);
      if (response.stoppedEarly) throw new Error("Image import stopped early; rerun the command to safely continue.");
    }

    const imageStatuses = imageResults.flatMap((result) => result.images).reduce((counts, image) => ({
      ...counts,
      [image.status]: ((counts as Record<string, number>)[image.status] ?? 0) + 1,
    }), {} as Record<string, number>);
    console.log(JSON.stringify({
      dryRun: false,
      products: imported.length,
      created: imported.filter((result) => result.status === "created").length,
      alreadyPresent: imported.filter((result) => result.status === "skipped").length,
      currency: currency.code,
      compareAtPrices: rows.filter((row) => row[SHOPIFY_PRODUCT_COLUMNS.indexOf("Variant Compare At Price")] !== "").length,
      inventory: "not supplied; inventory tracking left off",
      categories: "not supplied",
      images: imageStatuses,
      csv: outputPath,
    }, null, 2));
    if (imageStatuses.failed || imageStatuses.pending) {
      throw new Error("Some images were not attached; rerun the command to retry pending images.");
    }
  } finally {
    await miniflare.dispose();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
