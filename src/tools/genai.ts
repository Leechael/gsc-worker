/**
 * Placeholder for extra generative-AI helpers.
 *
 * Aggregate generative AI clicks, impressions, and CTR are available on the
 * Search Analytics tools via scope=generativeAi. This module stays empty:
 * AI Overviews and AI Mode are not separate API fields, and query-level
 * breakdowns are not included. Anything added here would be a heuristic and
 * must be labeled as such. Off unless GSC_ENABLE_GENAI=true.
 */
export const GENAI_FEATURE_FLAG = 'GSC_ENABLE_GENAI';
