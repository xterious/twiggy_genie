import { google } from "@ai-sdk/google";
import { openai } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";

/** The one place that knows about model providers. LLM_MODEL picks the model, and its name picks the provider. */
export const modelId = () => process.env.LLM_MODEL || "gpt-6-luna";
const isGemini = () => modelId().startsWith("gemini");
export const modelKeyName = () => (isGemini() ? "GOOGLE_GENERATIVE_AI_API_KEY" : "OPENAI_API_KEY");
export const getModel = (): LanguageModel => (isGemini() ? google(modelId()) : openai(modelId()));

const effort = () => process.env.LLM_THINKING || "low";
export const modelOptions = () => ({
  google: { thinkingConfig: { thinkingLevel: effort() } },
  openai: { ...(/^gpt-4/.test(modelId()) ? {} : { reasoningEffort: effort() }), store: false }, // chats hold addresses and allergies, so OpenAI must not keep them
});
