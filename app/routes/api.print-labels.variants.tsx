import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { bulkVariantsForProducts } from "../services/catalog/printLabels.server";
import { barcodeStatuses } from "../services/barcode/status.server";

/**
 * Level-2 variants for the Print Labels page.
 * Accepts ONE product (`productGid`) or a LIST (`productGids`, comma
 * separated, hard-capped at 500 products) — the list form powers "Select
 * all products" and parent checkboxes in a SINGLE query.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const url = new URL(request.url);
  const q = url.searchParams.get("q");

  const gids = (
    url.searchParams.get("productGids") ?? url.searchParams.get("productGid") ?? ""
  )
    .split(",")
    .map((gid) => gid.trim())
    .filter(Boolean);

  if (gids.length === 0) {
    return new Response(
      JSON.stringify({ variants: [], error: "Missing productGid(s)" }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
  }

  if (gids.some((gid) => !/^gid:\/\/shopify\/Product\/\d+$/.test(gid))) {
    return new Response(
      JSON.stringify({ variants: [], error: "Invalid product GID" }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
  }

  try {
    const [variants, products, syncState, runningSync] = await Promise.all([
      bulkVariantsForProducts(prisma, session.shop, gids, q),
      prisma.cachedProduct.findMany({
        where: { shopId: session.shop, gid: { in: gids } },
        select: { gid: true, title: true, productType: true, imageUrl: true },
      }),
      prisma.syncState.findUnique({
        where: { shopId: session.shop },
        select: { lastFullSyncAt: true },
      }),
      prisma.jobRun.findFirst({
        where: { shopId: session.shop, type: "catalog_sync", status: "running" },
        select: { id: true },
      }),
    ]);
    const statuses = await barcodeStatuses(session.shop, variants.map((variant) => variant.gid));
    const withStatus = variants.map((variant) => ({ ...variant, barcodeStatus: statuses.get(variant.gid) ?? "missing" }));
    const productsWithCounts = products.map((product) => {
      const productVariants = variants.filter((variant) => variant.productGid === product.gid);
      return {
        ...product,
        variantCount: productVariants.length,
        withBarcode: productVariants.filter((variant) => Boolean(variant.barcode)).length,
        stockSum: productVariants.reduce((sum, variant) => sum + (variant.inventoryQuantity ?? 0), 0),
        matchedVariantGids: [],
      };
    });
    return new Response(JSON.stringify({
      variants: withStatus,
      products: productsWithCounts,
      catalogSyncState: runningSync
        ? "running"
        : syncState?.lastFullSyncAt
          ? "ready"
          : "pending",
    }), {
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  } catch (error) {
    // e.g. over the bulk cap
    return new Response(
      JSON.stringify({
        variants: [],
        error: error instanceof Error ? error.message : "bulk variants failed",
      }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
  }
};
