import { describe, expect, it } from "vitest";

import {
  MAX_VARIANT_GIDS,
  normalizeProductGid,
  parseProductBarcodeActionRequest,
  sortVariantsForDisplay,
  summarizeVariants,
  variantHasBarcode,
} from "../app/services/barcode/productAction.shared";

const PRODUCT_GID = "gid://shopify/Product/123456789";
const VARIANT = (id: number) => `gid://shopify/ProductVariant/${id}`;

describe("normalizeProductGid", () => {
  it("normalizes a numeric Shopify product ID", () => {
    expect(normalizeProductGid("123456789")).toBe(PRODUCT_GID);
  });

  it("passes through a valid product GID", () => {
    expect(normalizeProductGid(PRODUCT_GID)).toBe(PRODUCT_GID);
  });

  it.each(["", "12x", "gid://shopify/ProductVariant/1", "gid://shopify/Product/abc", null, 123])(
    "rejects an invalid product ID: %s",
    (value) => {
      expect(normalizeProductGid(value)).toBeNull();
    },
  );
});

describe("parseProductBarcodeActionRequest", () => {
  describe("generate variantGids validation", () => {
    it("accepts a valid, non-empty selection", () => {
      const parsed = parseProductBarcodeActionRequest({
        operation: "generate",
        productGid: PRODUCT_GID,
        variantGids: [VARIANT(1), VARIANT(2)],
      });
      expect(parsed).toEqual({
        ok: true,
        value: {
          operation: "generate",
          productGid: PRODUCT_GID,
          variantGids: [VARIANT(1), VARIANT(2)],
        },
      });
    });

    it("de-duplicates repeated GIDs while preserving order", () => {
      const parsed = parseProductBarcodeActionRequest({
        operation: "generate",
        productGid: PRODUCT_GID,
        variantGids: [VARIANT(9), VARIANT(3), VARIANT(9), VARIANT(3), VARIANT(9)],
      });
      expect(parsed).toEqual({
        ok: true,
        value: {
          operation: "generate",
          productGid: PRODUCT_GID,
          variantGids: [VARIANT(9), VARIANT(3)],
        },
      });
    });

    it("rejects an empty selection with no_variants_selected", () => {
      const parsed = parseProductBarcodeActionRequest({
        operation: "generate",
        productGid: PRODUCT_GID,
        variantGids: [],
      });
      expect(parsed).toEqual({
        ok: false,
        error: {
          code: "no_variants_selected",
          message: expect.any(String),
        },
      });
    });

    it("rejects a missing selection with no_variants_selected", () => {
      const parsed = parseProductBarcodeActionRequest({
        operation: "generate",
        productGid: PRODUCT_GID,
      });
      expect(parsed).toEqual({
        ok: false,
        error: {
          code: "no_variants_selected",
          message: expect.any(String),
        },
      });
    });

    it("rejects a non-array selection with invalid_variant_gids", () => {
      const parsed = parseProductBarcodeActionRequest({
        operation: "generate",
        productGid: PRODUCT_GID,
        variantGids: VARIANT(1),
      });
      expect(parsed).toEqual({
        ok: false,
        error: {
          code: "invalid_variant_gids",
          message: expect.any(String),
        },
      });
    });

    it("rejects a wrong GID type (Product instead of ProductVariant)", () => {
      const parsed = parseProductBarcodeActionRequest({
        operation: "generate",
        productGid: PRODUCT_GID,
        variantGids: [VARIANT(1), PRODUCT_GID],
      });
      expect(parsed).toEqual({
        ok: false,
        error: {
          code: "invalid_variant_gids",
          message: expect.any(String),
        },
      });
    });

    it("rejects non-string entries", () => {
      const parsed = parseProductBarcodeActionRequest({
        operation: "generate",
        productGid: PRODUCT_GID,
        variantGids: [VARIANT(1), 42, null],
      });
      expect(parsed).toEqual({
        ok: false,
        error: {
          code: "invalid_variant_gids",
          message: expect.any(String),
        },
      });
    });

    it("rejects more unique variants than the cap, but not duplicated ones", () => {
      const tooMany = Array.from({ length: MAX_VARIANT_GIDS + 1 }, (_, i) =>
        VARIANT(i + 1),
      );
      expect(
        parseProductBarcodeActionRequest({
          operation: "generate",
          productGid: PRODUCT_GID,
          variantGids: tooMany,
        }),
      ).toMatchObject({ ok: false, error: { code: "invalid_variant_gids" } });

      // Heavy duplication under the unique cap is still fine.
      const duplicated = new Array(MAX_VARIANT_GIDS).fill(VARIANT(1));
      expect(
        parseProductBarcodeActionRequest({
          operation: "generate",
          productGid: PRODUCT_GID,
          variantGids: duplicated,
        }),
      ).toMatchObject({ ok: true, value: { variantGids: [VARIANT(1)] } });
    });
  });

  describe("status and printUrl are unchanged", () => {
    it("parses status without a variantGids field", () => {
      expect(
        parseProductBarcodeActionRequest({
          operation: "status",
          productGid: PRODUCT_GID,
        }),
      ).toEqual({
        ok: true,
        value: { operation: "status", productGid: PRODUCT_GID },
      });
    });

    it("ignores a variantGids field on status (extra fields are never trusted)", () => {
      expect(
        parseProductBarcodeActionRequest({
          operation: "status",
          productGid: PRODUCT_GID,
          variantGids: [VARIANT(1)],
        }),
      ).toEqual({
        ok: true,
        value: { operation: "status", productGid: PRODUCT_GID },
      });
    });

    it("parses printUrl without a variantGids field", () => {
      expect(
        parseProductBarcodeActionRequest({
          operation: "printUrl",
          productGid: PRODUCT_GID,
        }),
      ).toEqual({
        ok: true,
        value: { operation: "printUrl", productGid: PRODUCT_GID },
      });
    });

    it("still rejects unknown operations and malformed product GIDs", () => {
      expect(
        parseProductBarcodeActionRequest({
          operation: "destroy",
          productGid: PRODUCT_GID,
        }),
      ).toMatchObject({ ok: false, error: { code: "invalid_operation" } });

      expect(
        parseProductBarcodeActionRequest({
          operation: "generate",
          productGid: "gid://shopify/ProductVariant/1",
          variantGids: [VARIANT(1)],
        }),
      ).toMatchObject({ ok: false, error: { code: "invalid_product_gid" } });
    });
  });
});

describe("barcode coverage helpers", () => {
  it("variantHasBarcode matches the engine skip rule (falsy means missing)", () => {
    expect(variantHasBarcode({ barcode: "0123456789" })).toBe(true);
    expect(variantHasBarcode({ barcode: "" })).toBe(false);
    expect(variantHasBarcode({ barcode: null })).toBe(false);
  });

  it("summarizeVariants keeps its existing totals", () => {
    expect(
      summarizeVariants([
        { barcode: "123" },
        { barcode: null },
        { barcode: "" },
      ]),
    ).toEqual({ total: 3, withBarcode: 1, withoutBarcode: 2 });
  });
});

describe("sortVariantsForDisplay", () => {
  it("orders by the numeric ProductVariant id, not lexicographically", () => {
    const sorted = sortVariantsForDisplay([
      { gid: VARIANT(10) },
      { gid: VARIANT(2) },
      { gid: VARIANT(1) },
    ]);
    expect(sorted.map((variant) => variant.gid)).toEqual([
      VARIANT(1),
      VARIANT(2),
      VARIANT(10),
    ]);
  });

  it("falls back to string order for non-matching GIDs and keeps the input untouched", () => {
    const input = [{ gid: "weird" }, { gid: VARIANT(2) }, { gid: "aaa" }];
    const sorted = sortVariantsForDisplay(input);
    // A non-matching gid is compared as a plain string against everything
    // else ("aaa" < "gid://..." < "weird").
    expect(sorted.map((variant) => variant.gid)).toEqual([
      "aaa",
      VARIANT(2),
      "weird",
    ]);
    expect(input.map((variant) => variant.gid)).toEqual(["weird", VARIANT(2), "aaa"]);
  });
});
