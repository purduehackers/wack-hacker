/** @fileoverview Send authenticated requests to the Purdue Hackers CMS. */
import { Result } from "better-result";
import { z } from "zod";

/**
 * @fileoverview Payload REST collections share authentication, pagination and error handling.
 * Validate responses before a tool projects them for the model.
 */
import {
  messageOf,
  RateLimited,
  Transient,
  UpstreamError,
} from "../../../../../../shared/core/errors.ts";
import { jsonCodec } from "../../../../../../shared/core/json.ts";
import { env } from "../../../env.ts";
import {
  CMS_WEB_ORIGIN,
  type DocumentId,
  documentId,
  documentSchema,
  type PayloadCollection,
  type PayloadDocument,
  payloadPaginationSchema,
  type richTextParagraph,
} from "./documents.ts";

const CMS_AUTH_COLLECTION = "service-accounts";
const REQUEST_TIMEOUT_MS = 15_000;

/** Payload's `where[field][equals]` filter: scalar predicates stringified into the query. */
type Where = Readonly<Record<string, { readonly equals: boolean | number | string }>>;

/** Write-only inputs Payload accepts that never appear on a read projection. */
interface PayloadWriteOnlyFields {
  readonly events: { readonly description?: ReturnType<typeof richTextParagraph> };
  readonly "hack-night-sessions": { readonly description?: ReturnType<typeof richTextParagraph> };
  readonly users: { readonly password?: string | undefined };
}

/** Body accepted by a create/update on a collection: its document fields plus write-only inputs. */
type PayloadWriteData<C extends PayloadCollection> = Partial<PayloadDocument<C>> &
  (C extends keyof PayloadWriteOnlyFields ? PayloadWriteOnlyFields[C] : unknown);

interface PayloadFindOptions<C extends PayloadCollection = PayloadCollection> {
  readonly collection: C;
  readonly limit?: number;
  readonly page?: number;
  readonly sort?: string | undefined;
  readonly where?: Where;
}

interface PayloadMutationOptions<C extends PayloadCollection = PayloadCollection> {
  readonly collection: C;
  readonly id?: DocumentId;
  readonly data?: PayloadWriteData<C>;
  readonly file?: File;
}

type PayloadRequest =
  | (PayloadFindOptions & { method: "GET"; id?: DocumentId })
  | (PayloadMutationOptions & { method: "POST" | "PATCH" | "DELETE" });

const errorBodySchema = jsonCodec(
  z.object({
    message: z.string().optional(),
    errors: z.array(z.object({ message: z.string().optional() })).optional(),
  }),
);

function responseDetail(body: string, fallback: string): string {
  const parsed = errorBodySchema.safeParse(body);
  if (parsed.success) {
    return parsed.data.errors?.[0]?.message ?? parsed.data.message ?? fallback;
  }
  return body.slice(0, 500) || fallback;
}

const service = "Payload CMS";

function failure(status: number, body: string, fallback: string) {
  if (status === 429) return new RateLimited({ service, retryAfterMs: 1_000 });
  if (status === 401)
    return new UpstreamError({ service, status, detail: "Check PAYLOAD_CMS_API_KEY" });
  const message = responseDetail(body, fallback);
  if (status >= 500)
    return new Transient({ operation: service, detail: `HTTP ${status}: ${message}` });
  const detail = status === 404 ? `${message} — check id/slug.` : message;
  return new UpstreamError({ service, status, detail });
}

function appendQuery(url: URL, input: PayloadFindOptions): void {
  if (input.limit !== undefined) url.searchParams.set("limit", String(input.limit));
  if (input.page !== undefined) url.searchParams.set("page", String(input.page));
  if (input.sort !== undefined) url.searchParams.set("sort", input.sort);
  if (input.where === undefined) return;
  for (const [field, predicate] of Object.entries(input.where)) {
    url.searchParams.set(`where[${field}][equals]`, String(predicate.equals));
  }
}

function setRequestBody(
  operation: PayloadMutationOptions,
  init: RequestInit & { headers: Headers },
): void {
  if (operation.file !== undefined) {
    const form = new FormData();
    form.append("file", operation.file);
    form.append("_payload", JSON.stringify(operation.data ?? {}));
    init.body = form;
  } else if (init.method !== "DELETE" || operation.data !== undefined) {
    init.headers.set("Content-Type", "application/json");
    init.body = JSON.stringify(operation.data ?? {});
  }
}

type PayloadResult<T> = Promise<Result<T, UpstreamError | RateLimited | Transient>>;

async function request<S extends z.ZodType>(
  operation: PayloadRequest,
  schema: S,
): PayloadResult<z.output<S>> {
  const apiKey = env.PAYLOAD_CMS_API_KEY;
  if (!apiKey)
    return Result.err(
      new UpstreamError({ service, status: 401, detail: "PAYLOAD_CMS_API_KEY is not configured" }),
    );

  const result = await Result.tryPromise({
    try: async () => {
      const { id, collection } = operation;
      const suffix = id === undefined ? "" : `/${encodeURIComponent(String(id))}`;
      const url = new URL(`/api/${collection}${suffix}`, CMS_WEB_ORIGIN);
      const headers = new Headers({
        Accept: "application/json",
        Authorization: `${CMS_AUTH_COLLECTION} API-Key ${apiKey}`,
      });
      const init: RequestInit & { headers: Headers } = {
        method: operation.method,
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      };
      if (operation.method === "GET") appendQuery(url, operation);
      else setRequestBody(operation, init);
      const response = await fetch(url, init);
      return { response, body: await response.text() };
    },
    catch: (cause) => new Transient({ operation: service, detail: messageOf(cause) }),
  });

  if (Result.isError(result)) return Result.err(result.error);
  const { response, body } = result.value;
  if (!response.ok) return Result.err(failure(response.status, body, response.statusText));
  const parsed = jsonCodec(schema).safeParse(body);
  if (!parsed.success)
    return Result.err(
      new Transient({
        operation: service,
        detail: `Invalid response: ${z.prettifyError(parsed.error)}`,
      }),
    );
  return Result.ok(parsed.data);
}

// Payload wraps writes in { doc } and returns reads directly.
const rawDocument = z.looseObject({ id: documentId.optional() });
const mutationEnvelope = z.object({ doc: rawDocument }).transform(({ doc }) => doc);

function mutation<C extends PayloadCollection>(
  input: PayloadMutationOptions<C>,
  method: "POST" | "PATCH" | "DELETE",
): PayloadResult<PayloadDocument<C>> {
  return request({ ...input, method }, mutationEnvelope.pipe(documentSchema(input.collection)));
}

export const payload = {
  find<C extends PayloadCollection>(query: PayloadFindOptions<C>) {
    return request(
      { ...query, method: "GET" },
      z.object({
        ...payloadPaginationSchema.shape,
        docs: z.array(documentSchema(query.collection)),
      }),
    );
  },
  findByID<C extends PayloadCollection>(input: {
    collection: C;
    id: DocumentId;
  }): PayloadResult<PayloadDocument<C>> {
    return request({ ...input, method: "GET" }, rawDocument.pipe(documentSchema(input.collection)));
  },
  create<C extends PayloadCollection>(input: PayloadMutationOptions<C>) {
    return mutation(input, "POST");
  },
  update<C extends PayloadCollection>(input: PayloadMutationOptions<C> & { id: DocumentId }) {
    return mutation(input, "PATCH");
  },
  delete<C extends PayloadCollection>(input: PayloadMutationOptions<C> & { id: DocumentId }) {
    return mutation(input, "DELETE");
  },
};

/** Keep default limits and sorting consistent across collections. */
export function paginationQuery(input: {
  limit?: number | undefined;
  page?: number | undefined;
  sort?: string | undefined;
}) {
  return {
    limit: input.limit ?? 25,
    page: input.page ?? 1,
    sort: input.sort || undefined,
  };
}

/** Expose only fields selected by the collection's projection. */
export function projectPage<T, P>(
  page: z.output<typeof payloadPaginationSchema> & { docs: T[] },
  project: (document: T) => P,
) {
  return JSON.stringify({
    total_docs: page.totalDocs,
    total_pages: page.totalPages,
    page: page.page,
    docs: page.docs.map(project),
  });
}
