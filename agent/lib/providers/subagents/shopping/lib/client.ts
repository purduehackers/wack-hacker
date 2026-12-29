import { Result } from "better-result";
import { z } from "zod";

import { Transient, UpstreamError } from "../../../../../../shared/core/errors.ts";
import { wireNull } from "../../../../../../shared/core/json.ts";
import { env } from "../../../env.ts";
import type { ProductResult } from "./shopping-types.ts";

const SERPAPI_URL = "https://serpapi.com/search.json";

const serpApiOrganicResultSchema = z.object({
  asin: z.string().optional(),
  title: z.string().optional(),
  link: z.string().optional(),
  link_clean: z.string().optional(),
  price: z.string().optional(),
  extracted_price: z.number().optional(),
  rating: z.number().optional(),
  thumbnail: z.string().optional(),
});
const serpApiResponseSchema = z.object({
  organic_results: z.array(serpApiOrganicResultSchema).optional(),
  error: z.string().optional(),
});
type SerpApiOrganicResult = z.output<typeof serpApiOrganicResultSchema>;

function parsePrice(result: SerpApiOrganicResult): number | null {
  if (result.extracted_price !== undefined) return result.extracted_price;
  const match = result.price?.match(/[\d,]+\.?\d*/);
  if (!match) return wireNull;
  const num = Number.parseFloat(match[0].replace(/,/g, ""));
  return Number.isFinite(num) ? num : wireNull;
}

function normalize(results: SerpApiOrganicResult[], limit: number): ProductResult[] {
  const products: ProductResult[] = [];
  for (const item of results) {
    if (!item.asin || !item.title) continue;
    products.push({
      asin: item.asin,
      title: item.title,
      price: parsePrice(item),
      rating: item.rating ?? wireNull,
      image: item.thumbnail ?? wireNull,
      url: item.link_clean ?? item.link ?? `https://www.amazon.com/dp/${item.asin}`,
    });
    if (products.length >= limit) break;
  }
  return products;
}

/** Count only results with a product identifier and a title toward the limit. */
export async function searchAmazon(
  query: string,
  maxResults: number,
): Promise<Result<ProductResult[], Transient | UpstreamError>> {
  const params = new URLSearchParams({
    engine: "amazon",
    amazon_domain: "amazon.com",
    k: query,
    api_key: env.SERPAPI_API_KEY ?? "",
  });
  // A network error can include the request URL with its API key.
  const response = await Result.tryPromise({
    try: () => fetch(`${SERPAPI_URL}?${params.toString()}`),
    catch: () => new Transient({ operation: "search Amazon", detail: "SerpAPI request failed" }),
  });
  if (Result.isError(response)) return Result.err(response.error);
  if (!response.value.ok) {
    return Result.err(
      new UpstreamError({
        service: "SerpAPI",
        status: response.value.status,
        detail: "Amazon search failed",
      }),
    );
  }

  const body = await Result.tryPromise({
    try: () => response.value.json(),
    catch: () => new UpstreamError({ service: "SerpAPI", status: 502, detail: "Invalid JSON" }),
  });
  if (Result.isError(body)) return Result.err(body.error);
  const decoded = serpApiResponseSchema.safeParse(body.value);
  if (!decoded.success) {
    return Result.err(
      new UpstreamError({
        service: "SerpAPI",
        status: 502,
        detail: `invalid response: ${z.prettifyError(decoded.error)}`,
      }),
    );
  }
  const data = decoded.data;
  if (data.error) {
    const key = env.SERPAPI_API_KEY;
    const detail = key ? data.error.replaceAll(key, "[redacted]") : data.error;
    return Result.err(new UpstreamError({ service: "SerpAPI", status: 502, detail }));
  }
  return Result.ok(normalize(data.organic_results ?? [], maxResults));
}
