import type {
  RedactionKind as RedactionKindSchema,
  RelayMessage as RelayMessageSchema,
  RelayRefusal as RelayRefusalSchema,
  RelayTool as RelayToolSchema,
  RelayToolCall as RelayToolCallSchema,
  UserProfile as UserProfileSchema,
} from "@heydovo/contracts";
import type { z } from "zod";

/** Types inferred from the contract schemas packages/contracts exports only as values. */
export type RelayMessage = z.infer<typeof RelayMessageSchema>;
export type RelayTool = z.infer<typeof RelayToolSchema>;
export type RelayToolCall = z.infer<typeof RelayToolCallSchema>;
export type RelayRefusal = z.infer<typeof RelayRefusalSchema>;
export type RedactionKind = z.infer<typeof RedactionKindSchema>;
export type UserProfile = z.infer<typeof UserProfileSchema>;
