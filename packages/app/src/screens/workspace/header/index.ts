/**
 * The workspace header. `WorkspaceHeader` is the full header and `WorkspaceCompactHeader` the
 * compact one; both read the enclosing workspace and feed a display component.
 */
export { WorkspaceHeader, type WorkspaceHeaderProps } from "./workspace-header";
export {
  WorkspaceCompactHeader,
  type WorkspaceCompactHeaderProps,
} from "./workspace-compact-header";
export { deriveWorkspaceHeaderFields, type WorkspaceHeaderFields } from "./header-fields";
