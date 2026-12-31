---
name: deep-research
description: Conduct fast, multi-source technical, market, or product research without needing a sandbox. Use when the user asks to research a topic, compare tools/pricing/competitors, verify up-to-date docs, or synthesize findings with citations.
---

# Deep Research

Deliver accurate, primary-source-backed answers quickly using `web_search`, `web_fetch` (sandboxFree: true), and `visualize`. Research public websites and named companies/products without inspecting workspace files, even if a VM or linked repository is present. Inspect source files only when the user identifies an existing codebase as the research target.

## Workflow
1. **Decompose the question** into 2–4 concrete sub-questions (facts, pricing/limits, architecture trade-offs, current status).
2. **Search in parallel** with targeted `web_search` queries (official docs, pricing pages, changelogs, primary benchmarks).
3. **Verify primary sources** with `web_fetch` (sandboxFree: true, GET or HEAD) on the most authoritative public URLs — never rely solely on search snippets when exact numbers, rates, or API signatures matter.
4. **Cross-check & reconcile contradictions** explicitly (note publication dates and version differences).
5. **Synthesize cleanly**:
   - Lead with the direct answer / recommendation.
   - Use compact comparison tables for multi-option trade-offs or pricing.
   - Use `visualize` when a chart or architecture diagram makes the data immediately clearer.
   - Cite exact sources inline and clearly flag any unverified gaps instead of guessing.
