import type { ChatMessage } from '../../providers/types.js';

export type Difficulty = 'simple' | 'complex';

export interface RouteDecision {
  difficulty: Difficulty;
  /** heuristic score (higher = harder); judge-only decisions report the heuristic score too */
  score: number;
  /** human-readable explanation, stored in the request log and shown in the console */
  reason: string;
  method: 'heuristic' | 'judge';
}

/** The router only ever sees the conversation. It must never see labels from the eval set. */
export interface DifficultyRouter {
  classify(messages: ChatMessage[]): Promise<RouteDecision>;
}
