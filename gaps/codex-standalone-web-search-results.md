# Codex standalone web search results are not shown

Codex's app-server `WebSearchItem.results` can carry opaque JSON from its
standalone search extension. YA currently does not consume that field. The
ordinary hosted `web_search_call` rows in the inspected rollout corpus have
no result payload and must not be used to infer the standalone result shape.
Capture an actual live payload and check what survives reload before adding
result rendering for this distinct case.

Found 2026-11-30 while reviewing the hosted web action rendering fix.
