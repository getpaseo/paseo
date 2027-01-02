import Desktop from "../desktop/src/NativePaseoDesktop";
import { createSqlite } from "./sqlite-ops";

export const { openDatabaseAsync } = createSqlite(Desktop);
