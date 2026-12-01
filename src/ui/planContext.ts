import { createContext } from "react";
import { MIN_REFRESH_S } from "../board/document";

/** The shortest refresh interval the plan allows, and the plan's name when it is the plan that sets it. */
export const RefreshFloor = createContext<{ seconds: number; plan: string | null }>({ seconds: MIN_REFRESH_S, plan: null });
