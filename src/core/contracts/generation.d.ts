/** Browser generation events; the native bridge validates completion before the host binds a session. */

import type { NodeAnsweredEvent, NodeProgressEvent } from "./engine.js";

export interface TextGenerationEvent {
  type: "text";
  delta: string;
}

export interface TitleGenerationEvent {
  type: "title";
  title: string;
}

/** Live search lifecycle; hosts project it without persisting tool/session state. */
export interface SearchGenerationEvent {
  type: "search";
  id: string;
  status: "searching" | "completed";
  action?: string;
  query?: string;
}

/** A native turn's session or its successful completion, separate from article text. */
export interface ConversationGenerationEvent {
  type: "session" | "conversation";
  nodeId: string;
  conversation: import("../conversation.js").BackendConversation;
  /** Complete output for this attempt when recovered after a disconnect. */
  markdown?: string;
}

export type GenerationEvent = TextGenerationEvent | TitleGenerationEvent | SearchGenerationEvent | ConversationGenerationEvent;

/** Browser host generation surface. Product prompts belong to the bridge. */
export interface Provider {
  answerBranch(context: unknown, signal: AbortSignal): AsyncIterable<GenerationEvent>;
  authorExplainer(context: unknown, signal: AbortSignal): AsyncIterable<GenerationEvent>;
  continueAnswer(context: { nodeId: string; session: import("../conversation.js").BackendConversation }, signal: AbortSignal): AsyncIterable<GenerationEvent>;
}

export interface RunOptions {
  id: string;
  initialMarkdown?: string;
  fallbackTitle?: string;
}

export interface RunSnapshot {
  id: string;
  seq: number;
  markdown: string;
  title: string;
}

export interface ProgressDocContext {
  nodeId?: string;
  progressFields?: Record<string, unknown>;
}

export interface AnsweredDocContext {
  nodeId: string;
  answeredFields?: Record<string, unknown>;
}

export declare class Run {
  constructor(options: RunOptions);
  accept(event: TextGenerationEvent | TitleGenerationEvent, context?: ProgressDocContext): NodeProgressEvent | null;
  replaceOutput(markdown: string): void;
  complete(context: AnsweredDocContext): NodeAnsweredEvent;
  snapshot(): RunSnapshot;
}
