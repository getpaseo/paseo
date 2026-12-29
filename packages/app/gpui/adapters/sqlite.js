import Desktop from "../desktop/src/NativePaseoDesktop";
import { createSqliteAdapter } from "./sqlite-ops";

const adapter = createSqliteAdapter(Desktop);

export const openDatabaseAsync = adapter.openDatabaseAsync;
