/**
 * Pure request-validation and summary helpers for the product More-actions
 * admin extensions (api.product-barcode-action.tsx). Kept free of Prisma /
 * Shopify imports so unit tests can cover them without a database.
 *
 * Security rules encoded here:
 * - the ONLY client inputs are `operation` (from a closed set), `productGid`
 *   (must be a literal Shopify product GID) and, for "generate" only,
 *   `variantGids` (a list of literal Shopify ProductVariant GIDs). The list is
 *   never trusted as-is: the route intersects it with the shop-scoped catalog
 *   cache rows of THIS product, so a forged or foreign GID can never be written.
 * - the shop domain is never part of the payload; it comes from the
 *   verified admin session.
 */

export const ALLOWED_OPERATIONS = ["status", "generate", "printUrl"] as const;
export type ProductBarcodeOperation = (typeof ALLOWED_OPERATIONS)[number];

/** Shopify product GIDs we accept: gid://shopify/Product/<numeric id> */
export const PRODUCT_GID_PATTERN = /^gid:\/\/shopify\/Product\/\d+$/;

/** Normalize a product ID supplied by a Shopify admin link or app deep link. */
export function normalizeProductGid(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const gid = /^\d+$/.test(value) ? `gid://shopify/Product/${value}` : value;
  return PRODUCT_GID_PATTERN.test(gid) ? gid : null;
}

/** Shopify ProductVariant GIDs we accept: gid://shopify/ProductVariant/<numeric id> */
export const VARIANT_GID_PATTERN = /^gid:\/\/shopify\/ProductVariant\/\d+$/;

/**
 * Upper bound on the (de-duplicated) variant GIDs accepted in one generate
 * request. Generous enough for the largest real Shopify product; it exists
 * only to bound payload size, never to reject a legitimate selection.
 */
export const MAX_VARIANT_GIDS = 1000;

export type ParsedProductBarcodeRequest =
  | { operation: "status" | "printUrl"; productGid: string }
  | { operation: "generate"; productGid: string; variantGids: string[] };

export type ProductBarcodeRequestErrorCode =
  | "invalid_payload"
  | "invalid_operation"
  | "invalid_product_gid"
  | "no_variants_selected"
  | "invalid_variant_gids";

export interface ProductBarcodeRequestError {
  code: ProductBarcodeRequestErrorCode;
  message: string;
}

export type ParseProductBarcodeRequestResult =
  | { ok: true; value: ParsedProductBarcodeRequest }
  | { ok: false; error: ProductBarcodeRequestError };

/**
 * Validates the decoded JSON body of an extension fetch. Accepts an exact
 * shape: { operation: "status" | "generate" | "printUrl", productGid: string,
 * variantGids?: string[] ("generate" only) }. Extra fields are ignored (never
 * trusted), missing/wrong fields are rejected.
 */
export function parseProductBarcodeActionRequest(
  payload: unknown,
): ParseProductBarcodeRequestResult {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return {
      ok: false,
      error: {
        code: "invalid_payload",
        message: "Invalid request body: expected a JSON object.",
      },
    };
  }

  const { operation, productGid, variantGids } = payload as Record<string, unknown>;

  if (
    typeof operation !== "string" ||
    !ALLOWED_OPERATIONS.includes(operation as ProductBarcodeOperation)
  ) {
    return {
      ok: false,
      error: {
        code: "invalid_operation",
        message: `Unknown operation. Supported operations: ${ALLOWED_OPERATIONS.join(", ")}.`,
      },
    };
  }

  if (
    typeof productGid !== "string" ||
    !PRODUCT_GID_PATTERN.test(productGid)
  ) {
    return {
      ok: false,
      error: {
        code: "invalid_product_gid",
        message:
          "Invalid product ID. Expected a Shopify product ID like gid://shopify/Product/123456789.",
      },
    };
  }

  if (operation === "generate") {
    // The selection is required for generate; "status" and "printUrl" ignore
    // any variantGids field entirely (extra fields are never trusted).
    const parsedVariants = parseVariantGids(variantGids);
    if (!parsedVariants.ok) {
      return parsedVariants;
    }
    return {
      ok: true,
      value: { operation, productGid, variantGids: parsedVariants.value },
    };
  }

  return {
    ok: true,
    value: { operation: operation as "status" | "printUrl", productGid },
  };
}

/**
 * Validates the "generate" variant selection: a non-empty array of literal
 * Shopify ProductVariant GIDs, de-duplicated (first occurrence wins), capped
 * at MAX_VARIANT_GIDS unique entries. The caller still MUST intersect the
 * result with this product's shop-scoped cache rows before writing.
 */
function parseVariantGids(
  variantGids: unknown,
): { ok: true; value: string[] } | { ok: false; error: ProductBarcodeRequestError } {
  if (variantGids === undefined || (Array.isArray(variantGids) && variantGids.length === 0)) {
    return {
      ok: false,
      error: {
        code: "no_variants_selected",
        message: "Select at least one variant to generate barcodes for.",
      },
    };
  }

  if (!Array.isArray(variantGids)) {
    return {
      ok: false,
      error: {
        code: "invalid_variant_gids",
        message:
          "Invalid variant selection: expected a list of Shopify variant IDs like gid://shopify/ProductVariant/123456789.",
      },
    };
  }

  const invalid = variantGids.some(
    (gid) => typeof gid !== "string" || !VARIANT_GID_PATTERN.test(gid),
  );
  if (invalid) {
    return {
      ok: false,
      error: {
        code: "invalid_variant_gids",
        message:
          "Invalid variant selection: expected a list of Shopify variant IDs like gid://shopify/ProductVariant/123456789.",
      },
    };
  }

  // De-duplicate, preserving the request order.
  const unique = [...new Set(variantGids as string[])];

  if (unique.length > MAX_VARIANT_GIDS) {
    return {
      ok: false,
      error: {
        code: "invalid_variant_gids",
        message: `Too many variants selected (${unique.length}); at most ${MAX_VARIANT_GIDS} are supported per request.`,
      },
    };
  }

  return { ok: true, value: unique };
}

export interface VariantBarcodeSummary {
  /** Total cached variants of the product. */
  total: number;
  /** Variants that already have a barcode (never overwritten by generate). */
  withBarcode: number;
  /** Variants missing a barcode (the only ones generate acts on). */
  withoutBarcode: number;
}

/**
 * Whether a variant already has a barcode. This is THE skip rule: generate
 * never touches a variant for which this is true. Falsy barcodes (null or
 * empty string) count as missing.
 */
export function variantHasBarcode(variant: { barcode: string | null }): boolean {
  return typeof variant.barcode === "string" && variant.barcode.length > 0;
}

/**
 * Barcode coverage for a product's variants. "Missing" matches the engine's
 * skip rule exactly (falsy barcode — never generate for a variant that
 * already has one).
 */
export function summarizeVariants(
  variants: ReadonlyArray<{ barcode: string | null }>,
): VariantBarcodeSummary {
  const withBarcode = variants.filter(variantHasBarcode).length;
  return {
    total: variants.length,
    withBarcode,
    withoutBarcode: variants.length - withBarcode,
  };
}

const VARIANT_GID_ID_PATTERN = /^gid:\/\/shopify\/ProductVariant\/(\d+)$/;

function variantNumericId(gid: string): bigint | null {
  const match = VARIANT_GID_ID_PATTERN.exec(gid);
  return match ? BigInt(match[1]) : null;
}

/**
 * Deterministic display order for a product's variants. The shop-scoped cache
 * does not store Shopify's variant `position`, so fall back to the numeric
 * ProductVariant id (which increases as variants are added), with a plain
 * string comparison for rows whose gid does not parse. Returns a new array;
 * the input is left untouched.
 */
export function sortVariantsForDisplay<T extends { gid: string }>(
  variants: ReadonlyArray<T>,
): T[] {
  return [...variants].sort((a, b) => {
    const aId = variantNumericId(a.gid);
    const bId = variantNumericId(b.gid);
    if (aId !== null && bId !== null && aId !== bId) {
      return aId < bId ? -1 : 1;
    }
    return a.gid < b.gid ? -1 : a.gid > b.gid ? 1 : 0;
  });
}
