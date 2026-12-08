import type { ActionFunctionArgs } from "react-router";
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { refetchAndUpsertProduct } from "../services/catalog/webhookApply.server";
import {
  parseProductBarcodeActionRequest,
  summarizeVariants,
  type ProductBarcodeRequestError,
} from "../services/barcode/productAction.shared";

/**
 * Backend for the two product More-actions admin extensions
 * ("Generate barcode" and "Print barcode labels").
 *
 * POST /api/product-barcode-action
 * Body: { operation: "status" | "generate", productGid: "gid://shopify/Product/<id>" }
 *
 * Contract:
 * - authenticate.admin verifies the signed ID-token that Shopify adds to
 *   extension fetches; every response goes through its `cors` helper so the
 *   extension origin can read it.
 * - the shop comes ONLY from the verified session; never from the body.
 * - variant IDs are NEVER taken from the client; they are derived from the
 *   shop-scoped CachedVariant rows (operation "generate" — Step 3).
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

interface CachedProductView {
  product: { gid: string; title: string | null; status: string | null };
  variants: Array<{ gid: string; barcode: string | null }>;
}

/** Shop-scoped cache read: the product row plus its variant gids/barcodes. */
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
    select: { gid: true, barcode: true },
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
  let cached = await loadProductWithVariants(ctx.shop, productGid);

  if (!cached) {
    let refreshed: boolean;
    try {
      refreshed = await refetchAndUpsertProduct(ctx.shop, ctx.admin, productGid);
    } catch (error) {
      // Refresh itself failed (Shopify API error, permissions, ...).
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

  const counts = summarizeVariants(cached.variants);
  return jsonOk(ctx, 200, {
    ok: true,
    operation: "status",
    product: {
      gid: cached.product.gid,
      title: cached.product.title,
      status: cached.product.status,
    },
    counts,
  });
}

export const action = async ({ request }: ActionFunctionArgs) => {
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
      case "status":
        return await handleStatus(ctx, parsed.value.productGid);
      case "generate":
        // Wired up in Step 3 (generateForVariants, no force).
        return jsonError(ctx, 501, {
          code: "not_implemented",
          message: "Barcode generation is not available yet.",
        });
    }
  } catch (error) {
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
