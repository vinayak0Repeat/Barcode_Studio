/**
 * Pure request-validation and summary helpers for the product More-actions
 * admin extensions (api.product-barcode-action.tsx). Kept free of Prisma /
 * Shopify imports so unit tests can cover them without a database.
 *
 * Security rules encoded here:
 * - the ONLY client inputs are `operation` (from a closed set) and
 *   `productGid` (must be a literal Shopify product GID). Variant IDs are
 *   NEVER accepted from the client; the route derives them from the
 *   shop-scoped catalog cache.
 * - the shop domain is never part of the payload; it comes from the
 *   verified admin session.
 */

export const ALLOWED_OPERATIONS = ["status", "generate", "printUrl"] as const;
export type ProductBarcodeOperation = (typeof ALLOWED_OPERATIONS)[number];

/** Shopify product GIDs we accept: gid://shopify/Product/<numeric id> */
export const PRODUCT_GID_PATTERN = /^gid:\/\/shopify\/Product\/\d+$/;

export interface ParsedProductBarcodeRequest {
  operation: ProductBarcodeOperation;
  productGid: string;
}

export type ProductBarcodeRequestErrorCode =
  | "invalid_payload"
  | "invalid_operation"
  | "invalid_product_gid";

export interface ProductBarcodeRequestError {
  code: ProductBarcodeRequestErrorCode;
  message: string;
}

export type ParseProductBarcodeRequestResult =
  | { ok: true; value: ParsedProductBarcodeRequest }
  | { ok: false; error: ProductBarcodeRequestError };

/**
 * Validates the decoded JSON body of an extension fetch. Accepts an exact
 * shape: { operation: "status" | "generate" | "printUrl", productGid: string }. Extra
 * fields are ignored (never trusted), missing/wrong fields are rejected.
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

  const { operation, productGid } = payload as Record<string, unknown>;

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

  return {
    ok: true,
    value: { operation: operation as ProductBarcodeOperation, productGid },
  };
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
 * Barcode coverage for a product's variants. "Missing" matches the engine's
 * skip rule exactly (falsy barcode — never generate for a variant that
 * already has one).
 */
export function summarizeVariants(
  variants: ReadonlyArray<{ barcode: string | null }>,
): VariantBarcodeSummary {
  const withBarcode = variants.filter(
    (variant) => typeof variant.barcode === "string" && variant.barcode.length > 0,
  ).length;
  return {
    total: variants.length,
    withBarcode,
    withoutBarcode: variants.length - withBarcode,
  };
}
