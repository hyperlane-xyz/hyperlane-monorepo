---
'@hyperlane-xyz/ccip-server': patch
---

The call commitments upload routes, `POST /calls` and `POST /calldata`, accepted request bodies up to 20 KiB; other routes kept the 10 KiB limit. Errors with a 4xx status other than rate limiting, including Fastify's own request errors, were answered with that status instead of 500, with a fixed message: `Payload too large` for 413, `Unsupported media type` for 415 and `Bad request` otherwise. Other errors were still answered with 500 and `Internal server error`.
