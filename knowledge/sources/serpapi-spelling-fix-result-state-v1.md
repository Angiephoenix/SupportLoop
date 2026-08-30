# SerpApi spelling-fix result-state diagnostic rule v1

Authoritative source: https://serpapi.com/api-status-and-error-codes

Verified against the official SerpApi page on 2026-08-27.

The official successful spelling-fix example includes this response fact:

```json
{
  "search_information": {
    "organic_results_state": "Some results for exact spelling but showing fixed spelling"
  }
}
```

The page identifies the example as HTTP 200 with `search_metadata.status` equal to `Success` and no top-level `error`. It separately documents the successful value `Results for exact spelling` for a response that does not carry this spelling-fix state.

## Governed diagnostic relationship

- Observe only the exact JSON value at `/search_information/organic_results_state`.
- Exact equality with the documented spelling-fix state supports only the response-data-or-shape diagnostic branch.
- A different value or a missing value does not support that branch.
- HTTP status and search status are not inferred from this response fact and are not used as facts by this record.
- The relationship is exploratory. It does not establish a confirmed root cause or any customer-facing action.

The repository source SHA-256 binds these reviewed bytes. It is not a digest of the live HTTPS page.
