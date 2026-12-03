import { z } from "zod";

export const PROMPT_SUGGESTION_UPDATE = "_cycle/prompt_suggestion";

export const PromptSuggestionUpdateSchema = z.object({
  sessionUpdate: z.literal(PROMPT_SUGGESTION_UPDATE),
  suggestion: z.string().trim().min(1),
});
export type PromptSuggestionUpdate = z.infer<typeof PromptSuggestionUpdateSchema>;
