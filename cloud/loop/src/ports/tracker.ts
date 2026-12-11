import type * as T from "../types.ts";

export interface Tracker {
  listIssueDocuments(issue: Pick<T.Issue, "id">): Promise<T.IssueDocument[]>;
  getDocumentContent(docId: number): Promise<string>;
  listTodo(): Promise<T.Issue[]>;
  get(number: number): Promise<T.Issue>;
  move(issue: T.Issue, stage: T.Stage): Promise<void>;
  comment(issue: T.Issue, text: string): Promise<void>;
  setLoopPhase(issue: T.Issue, phase: T.LoopPhase | null, at: Date): Promise<void>;
  listDocuments(): Promise<T.DocumentEntry[]>;
  createDocument(parentId: number | null, title: string, content: string): Promise<{ id: number }>;
  updateDocument?(docId: number, title: string, content: string): Promise<void>;
  linkDocument(issue: T.Issue, docId: number): Promise<void>;
  unlinkDocument?(issue: T.Issue, docId: number): Promise<void>;
  setDescription(issue: T.Issue, description: string): Promise<void>;
  createIssue(input: T.NewIssue): Promise<{ id: number; number: number }>;
  linkIssues(from: T.Issue, toId: number, kind: "relates" | "blocks"): Promise<void>;
  listBacklog(): Promise<T.Issue[]>;
  listInProgress(): Promise<T.Issue[]>;
  listBacklogRows(): Promise<T.BacklogRow[]>;
  listComments(issue: Pick<T.Issue, "id" | "key">): Promise<T.IssueComment[]>;
  setTitle(issue: T.Issue, title: string): Promise<void>;
  setType(issue: T.Issue, typeId: number): Promise<void>;
  setPriority(issue: T.Issue, priority: T.Priority | null): Promise<void>;
  addLabel(issue: T.Issue, labelId: number): Promise<void>;
  removeLabel(issue: T.Issue, labelId: number): Promise<void>;
}
