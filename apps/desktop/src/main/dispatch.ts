import { API_METHODS, type ApiMethod, type AppApi } from "@cycle/ui/api";

type Split<S extends string, A extends string = never> = S extends `${infer H} ${infer T}`
  ? Split<T, A | H>
  : A | S;
const words = <S extends string>(s: S) => s.split(" ") as unknown as readonly Split<S>[];

export const MAIN_METHODS = words(
  "copyText browserLoad browserBack browserForward browserShow browserState copyImage saveImage updateState checkForUpdate installUpdate interfaceState interfaceBooted applyInterfaceUpdate track analytics setAnalytics preferences setPreferences account signIn cancelSignIn signOut syncGateway teamModelsStatus refreshTeamModels reconnectTeamModels loopProjects workspaceRepo loopRuns loopBoard loopTimeline loopStats loopTicket loopRun loopCancelRun loopDismissBlockedRun loopRetryIntents loopOperatorActions loopUndoOperatorAction loopAct loopGraphAct loopActMany loopCreateTicket loopUpdateTicket loopSaveTicketSteps loopSetTicketAgent loopTicketDocuments loopAttachTicketDocument loopDetachTicketDocument loopDocumentTickets loopCreateTicketDocument loopChat loopProjectChat loopNotices loopDismissNotices loopSession loopAnswerPermission",
) satisfies readonly ApiMethod[];

export type MainMethod = (typeof MAIN_METHODS)[number];
type Handler = (...args: unknown[]) => unknown;
export type Handlers = Record<MainMethod, Handler>;
export type ManagerApi = Omit<AppApi, MainMethod>;

const app: ReadonlySet<string> = new Set(API_METHODS);
const main: ReadonlySet<string> = new Set(MAIN_METHODS);

export const dispatch =
  (manager: ManagerApi, own: Handlers, open: () => boolean = () => true) =>
  (method: string, args: unknown[]): unknown => {
    if (!app.has(method)) throw new Error(`Refused: ${method} is not a method of the app`);
    const mine = main.has(method);
    if (!mine && !open()) throw new Error("Refused: sign in to Cycle first");
    const target = mine
      ? (own as Record<string, unknown>)
      : (manager as unknown as Record<string, unknown>);
    const handler = target[method];
    if (typeof handler !== "function") throw new Error(`${method} is not answered here`);
    return (handler as Handler).apply(mine ? own : manager, args);
  };
