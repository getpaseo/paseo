// The only module that imports the whole Lucide barrel. It evaluates all icons, so `index.ts`
// loads it with `import()`: on web it becomes its own chunk, and nothing pays for it until a
// plugin icon is drawn.
import * as lucide from "lucide-react-native";

export const lucideIcons: Readonly<Record<string, unknown>> = lucide;
