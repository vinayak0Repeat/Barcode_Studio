import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { refetchAndUpsertProduct } from "../services/catalog/webhookApply.server";
import {
  generateForVariants,
  getBarcodeConfig,
  assertSafeToWrite,
  CatalogSyncPendingError,
  CatalogSyncRunningError,
  BatchAbortedError,
  BatchDegradedError,
} from "../services/barcode/engine.server";
import { generationSupported } from "../services/barcode/validate.server";
import {
  assertWriteAllowed,
  WriteNotAllowedError,
} from "../services/shopify/barcodeWriter.server";
import { ShopifyGraphQLRequestError } from "../services/shopify/client.server";
import {
  parseProductBarcodeActionRequest,
  summarizeVariants,
  variantHasBarcode,
  sortVariantsForDisplay,
  type ProductBarcodeRequestError,
} from "../services/barcode/productAction.shared";

/**
 * Backend for the two product More-actions admin extensions
 * ("Generate barcode" and "Print barcode labels").
 *
 * POST /api/product-barcode-action
 * Body: { operation: "status" | "generate" | "printUrl",
 *         productGid: "gid://shopify/Product/<id>",
 *         variantGids?: string[] (generate only) }
 *
 * Contract:
 * - authenticate.admin verifies the signed ID-token that Shopify adds to
 *   extension fetches; every response goes through its `cors` helper so the
 *   extension origin can read it.
 * - the shop comes ONLY from the verified session; never from the body.
 * - the client's `variantGids` selection is never trusted as-is: generate
 *   intersects it with the shop-scoped CachedVariant rows of THIS product, so
 *   a forged or foreign variant GID can never be written, and variants that
 *   already have a barcode are always skipped (never overwritten).
 * - errors are safe, coded messages; no stack traces or secrets in responses.
 */

const JSON_HEADERS = {
  "content-type": "application/json",
  "cache-control": "no-store",
};

interface RouteContext {
  cors: (response: Response) => Response;
  shop: string;
  admin: AdminApiContext;
}

function jsonOk(
  ctx: RouteContext,
  status: number,
  body: Record<string, unknown>,
): Response {
  return ctx.cors(
    new Response(JSON.stringify(body), { status, headers: JSON_HEADERS }),
  );
}

function jsonError(
  ctx: RouteContext,
  status: number,
  error: ProductBarcodeRequestError | { code: string; message: string },
): Response {
  return ctx.cors(
    new Response(JSON.stringify({ ok: false, error }), {
      status,
      headers: JSON_HEADERS,
    }),
  );
}

function missingTokenResponse(): Response {
  return new Response(
    JSON.stringify({
      ok: false,
      error: {
        code: "unauthorized",
        message: "A valid Shopify session token is required.",
      },
    }),
    {
      status: 401,
      headers: {
        ...JSON_HEADERS,
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "Authorization, Content-Type",
        "access-control-allow-methods": "POST, OPTIONS",
      },
    },
  );
}

interface CachedProductView {
  product: { gid: string; title: string | null; status: string | null };
  variants: Array<{
    gid: string;
    title: string | null;
    sku: string | null;
    barcode: string | null;
  }>;
}

/** The per-variant view the extension's selection list is built from. */
interface VariantSelectionView {
  gid: string;
  title: string | null;
  sku: string | null;
  barcode: string | null;
  hasBarcode: boolean;
}

function variantViews(
  variants: ReadonlyArray<CachedProductView["variants"][number]>,
): VariantSelectionView[] {
  return sortVariantsForDisplay(variants).map((variant) => ({
    gid: variant.gid,
    title: variant.title,
    sku: variant.sku,
    barcode: variant.barcode,
    hasBarcode: variantHasBarcode(variant),
  }));
}

/** Build the embedded Print Labels URL from authenticated app/store context. */
function handlePrintUrl(ctx: RouteContext, productGid: string): Response {
  const apiKey = process.env.SHOPIFY_API_KEY;
  if (!apiKey) {
    return jsonError(ctx, 500, {
      code: "app_configuration_error",
      message: "Barcode Studio could not resolve its Shopify app URL. Please try again later.",
    });
  }

  const storeSlug = ctx.shop.replace(/\.myshopify\.com$/i, "");
  if (!storeSlug) {
    return jsonError(ctx, 500, {
      code: "app_configuration_error",
      message: "Barcode Studio could not resolve this store's Shopify admin URL.",
    });
  }

  const url = new URL(
    `https://admin.shopify.com/store/${encodeURIComponent(storeSlug)}/apps/${encodeURIComponent(apiKey)}/app/print-labels`,
  );
  url.searchParams.set("productGid", productGid);
  return jsonOk(ctx, 200, { ok: true, operation: "printUrl", url: url.toString() });
}

/** Shop-scoped cache read: the product row plus its variants. */
async function loadProductWithVariants(
  shop: string,
  productGid: string,
): Promise<CachedProductView | null> {
  const product = await prisma.cachedProduct.findUnique({
    where: { shopId_gid: { shopId: shop, gid: productGid } },
    select: { gid: true, title: true, status: true },
  });
  if (!product) return null;
  const variants = await prisma.cachedVariant.findMany({
    where: { shopId: shop, productGid },
    select: { gid: true, title: true, sku: true, barcode: true },
  });
  return { product, variants };
}

/**
 * Read-only status: barcode coverage for one product. If the product is not
 * in the cache (newly created, or cache repopulating), refresh it from
 * Shopify first, then re-query. Never writes to Shopify.
 */
async function handleStatus(
  ctx: RouteContext,
  productGid: string,
): Promise<Response> {
  const resolved = await resolveProduct(ctx, productGid);
  if (resolved instanceof Response) return resolved;

  const counts = summarizeVariants(resolved.variants);
  return jsonOk(ctx, 200, {
    ok: true,
    operation: "status",
    product: {
      gid: resolved.product.gid,
      title: resolved.product.title,
      status: resolved.product.status,
    },
    counts,
    variants: variantViews(resolved.variants),
  });
}

/**
 * Resolves the product from the shop-scoped cache, refreshing it from
 * Shopify (read-only) when it is not cached. Shared by status + generate.
 * Returns a 404/502 Response on failure, or the cached view.
 */
async function resolveProduct(
  ctx: RouteContext,
  productGid: string,
): Promise<CachedProductView | Response> {
  let cached = await loadProductWithVariants(ctx.shop, productGid);

  if (!cached) {
    let refreshed: boolean;
    try {
      refreshed = await refetchAndUpsertProduct(ctx.shop, ctx.admin, productGid);
    } catch (error) {
      console.error(
        `product-barcode-action: cache refresh failed for ${ctx.shop} ${productGid}:`,
        error,
      );
      return jsonError(ctx, 502, {
        code: "catalog_refresh_failed",
        message:
          "Barcode Studio could not load this product from Shopify. Please try again in a moment.",
      });
    }
    if (!refreshed) {
      // refetchAndUpsertProduct returned false: the product no longer exists.
      return jsonError(ctx, 404, {
        code: "product_not_found",
        message: "This product was not found in the store.",
      });
    }
    cached = await loadProductWithVariants(ctx.shop, productGid);
    if (!cached) {
      return jsonError(ctx, 404, {
        code: "product_not_found",
        message: "This product was not found in the store.",
      });
    }
  }

  return cached;
}

/**
 * Operation "generate": assign barcodes to the SELECTED variants of this
 * product that are MISSING one, via the existing engine. Never passes force —
 * variants that already have a barcode are skipped and never overwritten.
 *
 * Security: the client's `variantGids` list is never trusted as-is. It is
 * intersected with the shop-scoped CachedVariant rows of THIS product, so a
 * forged variant GID (another product's, or another shop's) is simply dropped
 * and can never reach the engine. Variants that already have a barcode are
 * dropped from the write set and reported in `skipped`. The engine re-verifies
 * both rules authoritatively (shop-scoped load, no force).
 *
 * Pre-flight checks call the engine's own exported guards so the extension
 * gets exact, actionable error codes (and no doomed JobRun rows are
 * claimed).
 */
async function handleGenerate(
  ctx: RouteContext,
  productGid: string,
  variantGids: string[],
): Promise<Response> {
  const resolved = await resolveProduct(ctx, productGid);
  if (resolved instanceof Response) return resolved;

  const summary = summarizeVariants(resolved.variants);

  if (summary.total === 0) {
    return jsonError(ctx, 400, {
      code: "no_variants",
      message: "This product has no variants, so there are no barcodes to generate.",
    });
  }

  if (summary.withoutBarcode === 0) {
    // Never overwrite: nothing missing means nothing to do (still a success).
    return jsonOk(ctx, 200, {
      ok: true,
      operation: "generate",
      product: {
        gid: resolved.product.gid,
        title: resolved.product.title,
        status: resolved.product.status,
      },
      nothingToDo: true,
      generated: 0,
      skipped: summary.withBarcode,
      jobRunId: null,
      counts: summary,
      variants: variantViews(resolved.variants),
    });
  }

  // Intersect the client's selection with THIS product's shop-scoped cache
  // rows. Foreign or forged GIDs are dropped here; already-barcoded variants
  // are dropped from the write set (skipped, never overwritten).
  const variantsByGid = new Map(
    resolved.variants.map((variant) => [variant.gid, variant]),
  );
  const knownSelected = variantGids.filter((gid) => variantsByGid.has(gid));
  const selectedWithBarcode = knownSelected.filter((gid) =>
    variantHasBarcode(variantsByGid.get(gid)!),
  );
  const toGenerate = knownSelected.filter(
    (gid) => !variantHasBarcode(variantsByGid.get(gid)!),
  );

  if (toGenerate.length === 0) {
    // The selection contains nothing this product is missing (e.g. a stale
    // modal). Same nothingToDo-style success as the all-barcoded case above.
    return jsonOk(ctx, 200, {
      ok: true,
      operation: "generate",
      product: {
        gid: resolved.product.gid,
        title: resolved.product.title,
        status: resolved.product.status,
      },
      nothingToDo: true,
      generated: 0,
      skipped: selectedWithBarcode.length,
      jobRunId: null,
      counts: summary,
      variants: variantViews(resolved.variants),
    });
  }

  // Write guard refusal: surface the existing reason verbatim.
  try {
    assertWriteAllowed(ctx.shop);
  } catch (error) {
    return jsonError(ctx, 403, {
      code: "write_guard_refusal",
      message:
        error instanceof Error
          ? error.message
          : "Shopify writes are disabled for this store.",
    });
  }

  // Catalog sync not done / still running.
  try {
    await assertSafeToWrite(ctx.shop);
  } catch (error) {
    if (
      error instanceof CatalogSyncPendingError ||
      error instanceof CatalogSyncRunningError
    ) {
      return jsonError(ctx, 409, {
        code:
          error instanceof CatalogSyncPendingError
            ? "catalog_sync_pending"
            : "catalog_sync_running",
        message: error.message,
      });
    }
    throw error;
  }

  // Unsupported barcode format (generation supports Code 128 only).
  const config = await getBarcodeConfig(ctx.shop);
  if (!generationSupported(config)) {
    return jsonError(ctx, 409, {
      code: "unsupported_barcode_format",
      message: `Barcode Studio generates Code 128 barcodes only. This store is configured for ${config.type}; change the barcode type in Barcode Studio settings.`,
    });
  }

  // Only the SELECTED variants that are missing a barcode; NO force option.
  const result = await generateForVariants(ctx.shop, ctx.admin, toGenerate, {});

  if (result.alreadyRunning) {
    return jsonError(ctx, 409, {
      code: "write_job_running",
      message:
        "Another barcode or SKU job is currently running for this store. Try again once it finishes.",
    });
  }

  // Fresh coverage after the engine updated the cache.
  const after = await loadProductWithVariants(ctx.shop, productGid);
  const counts = summarizeVariants(after?.variants ?? []);

  return jsonOk(ctx, 200, {
    ok: true,
    operation: "generate",
    product: {
      gid: resolved.product.gid,
      title: resolved.product.title,
      status: resolved.product.status,
    },
    generated: result.assignments.length,
    // Everything selected-but-not-written was skipped (already-barcoded rows
    // plus, in a race, rows that gained a barcode before the engine ran).
    skipped: knownSelected.length - result.assignments.length,
    jobRunId: result.jobRunId,
    counts,
    variants: variantViews(after?.variants ?? []),
  });
}

export const action = async ({ request }: ActionFunctionArgs) => {
  // authenticate.admin treats requests without a token as embedded document
  // loads and can return an App Bridge page. An extension POST is an API call,
  // so reject a missing token explicitly; tokens that are present are still
  // verified by authenticate.admin below.
  if (!request.headers.get("authorization")?.trim()) {
    return missingTokenResponse();
  }

  const { session, admin, cors } = await authenticate.admin(request);
  const ctx: RouteContext = { cors, shop: session.shop, admin };

  if (request.method !== "POST") {
    return jsonError(ctx, 405, {
      code: "method_not_allowed",
      message: "Use POST with a JSON body.",
    });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return jsonError(ctx, 400, {
      code: "invalid_json",
      message: "Invalid request body: expected JSON.",
    });
  }

  const parsed = parseProductBarcodeActionRequest(payload);
  if (!parsed.ok) {
    return jsonError(ctx, 400, parsed.error);
  }

  try {
    switch (parsed.value.operation) {
      case "printUrl":
        return handlePrintUrl(ctx, parsed.value.productGid);
      case "status":
        return await handleStatus(ctx, parsed.value.productGid);
      case "generate":
        return await handleGenerate(
          ctx,
          parsed.value.productGid,
          parsed.value.variantGids,
        );
    }
  } catch (error) {
    // Classify engine/Shopify failures into distinct, actionable codes.
    if (error instanceof WriteNotAllowedError) {
      // TOCTOU: the guard flipped between pre-flight and the write.
      return jsonError(ctx, 403, {
        code: "write_guard_refusal",
        message: error.message,
      });
    }
    if (error instanceof BatchDegradedError || error instanceof BatchAbortedError) {
      // The batch was rolled back (aborted) or partially compensated (degraded).
      console.error(
        `product-barcode-action write failed for ${ctx.shop}:`,
        error,
      );
      return jsonError(ctx, 502, {
        code: "write_failed",
        message:
          "Writing the barcodes to Shopify failed and was rolled back. Please try again.",
      });
    }
    if (error instanceof ShopifyGraphQLRequestError) {
      console.error(
        `product-barcode-action Shopify API error for ${ctx.shop}:`,
        error.message,
      );
      return jsonError(ctx, 502, {
        code: "shopify_api_error",
        message:
          "Shopify rejected the request (missing permission or API error). Please try again.",
      });
    }
    console.error(
      `product-barcode-action failed for ${ctx.shop} (${parsed.value.operation}):`,
      error,
    );
    return jsonError(ctx, 500, {
      code: "unexpected_error",
      message: "Barcode Studio hit an unexpected error. Please try again.",
    });
  }
};

/**
 * The Shopify app package answers extension CORS preflights from
 * authenticate.admin before checking for a session token. In the installed
 * package that response includes origin + requested headers but omits
 * Access-Control-Allow-Methods, so add the methods this endpoint supports.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  let auth: Awaited<ReturnType<typeof authenticate.admin>>;
  try {
    auth = await authenticate.admin(request);
  } catch (error) {
    // authenticate.admin deliberately throws its 204 preflight Response;
    // pass it through with the missing method header added. OPTIONS never
    // requires a session token (verified in the installed package helper).
    if (request.method === "OPTIONS" && error instanceof Response) {
      error.headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    }
    throw error;
  }

  const ctx: RouteContext = {
    cors: auth.cors,
    shop: auth.session.shop,
    admin: auth.admin,
  };
  return jsonError(ctx, 405, {
    code: "method_not_allowed",
    message: "Use POST with a JSON body.",
  });
};
