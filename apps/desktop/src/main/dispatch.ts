import { API_METHODS, type ApiMethod, type AppApi } from "@cycle/ui/api";

export const MAIN_METHODS = [
  "copyText",
  "browserLoad",
  "browserBack",
  "browserForward",
  "browserShow",
  "browserState",
  "copyImage",
  "saveImage",
  "updateState",
  "checkForUpdate",
  "installUpdate",
  "interfaceState",
  "interfaceBooted",
  "applyInterfaceUpdate",
  "track",
  "analytics",
  "setAnalytics",
  "preferences",
  "setPreferences",
  "account",
  "signIn",
  "cancelSignIn",
  "signOut",
  "syncGateway",
  "teamModelsStatus",
  "refreshTeamModels",
  "reconnectTeamModels",
  "loopProjects",
  "workspaceRepo",
  "loopRuns",
  "loopBoard",
  "loopTimeline",
  "loopStats",
  "loopTicket",
  "loopRun",
  "loopCancelRun",
  "loopDismissBlockedRun",
  "loopRetryIntents",
  "loopOperatorActions",
  "loopUndoOperatorAction",
  "loopAct",
  "loopGraphAct",
  "loopActMany",
  "loopChat",
  "loopNotices",
] as const satisfies readonly ApiMethod[];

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
    const handler = mine
      ? (own as Record<string, unknown>)[method]
      : (manager as unknown as Record<string, unknown>)[method];
    if (typeof handler !== "function") throw new Error(`${method} is not answered here`);
    return (handler as Handler).apply(mine ? own : manager, args);
  };
